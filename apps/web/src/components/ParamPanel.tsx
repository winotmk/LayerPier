import { useQuery } from '@tanstack/react-query';
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Image as ImageIcon,
  Link2,
  Pin,
  Play,
  Plus,
  Trash2,
  X
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CatalogModel, CatalogResponse, GenerateParams } from '@aiw/contracts';
import { incompatibleFields } from '@aiw/domain';
import { api } from '../lib/api';
import { useCanvasStore } from '../state/canvas';
import { formatAmount } from '../lib/format';
import { Badge, Button, Field, Modal, Select, TextArea, TextInput, useToast } from './ui';
import { useLocalDraft } from '../hooks/useLocalDraft';

interface ParamPanelProps {
  nodeId: string;
  canEdit: boolean;
  onRun: (nodeId: string) => void;
}

const AUTOSAVE_IDLE_MS = 600;
const AUTOSAVE_MAX_MS = 3000;

export function ParamPanel({ nodeId, canEdit, onRun }: ParamPanelProps) {
  const store = useCanvasStore;
  const toast = useToast();
  const [collapsed, setCollapsed] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [modelIssues, setModelIssues] = useState<{ model: CatalogModel; issues: Array<{ field: string; message: string }> } | null>(null);
  const [orderHint, setOrderHint] = useState(false);

  const node = useCanvasStore((s) => s.display.nodes.find((n) => n.id === nodeId));
  const draft = useCanvasStore((s) => s.drafts[nodeId]);
  const status = useCanvasStore((s) => s.statuses[nodeId]);
  const edges = useCanvasStore((s) => s.display.edges);
  const displayNodes = useCanvasStore((s) => s.display.nodes);
  const displayVersions = useCanvasStore((s) => s.display.versions);

  const catalog = useQuery<CatalogResponse>({
    queryKey: ['catalog'],
    queryFn: () => api.get<CatalogResponse>('/catalog'),
    staleTime: 60_000
  });

  const debounceRef = useRef<number | null>(null);
  const maxTimerRef = useRef<number | null>(null);
  const orderRef = useRef<string>('');

  const inputs = useMemo(
    () =>
      edges
        .filter((e) => e.targetId === nodeId && !e.deletedAt)
        .sort((a, b) => a.position - b.position),
    [edges, nodeId]
  );

  const params: GenerateParams = useMemo(() => {
    const raw = (draft?.params ?? node?.params ?? {}) as GenerateParams & { text?: string };
    return {
      prompt: typeof raw.prompt === 'string' ? raw.prompt : '',
      negativePrompt: typeof raw.negativePrompt === 'string' ? raw.negativePrompt : undefined,
      size: typeof raw.size === 'string' ? raw.size : undefined,
      quality: typeof raw.quality === 'string' ? raw.quality : undefined,
      count: typeof raw.count === 'number' ? raw.count : 1,
      seed: typeof raw.seed === 'number' ? raw.seed : undefined,
      transparent: typeof raw.transparent === 'boolean' ? raw.transparent : undefined
    };
  }, [draft?.params, node?.params]);

  const modelId = draft?.modelId ?? node?.modelId ?? null;
  const model = useMemo(
    () => catalog.data?.models.find((m) => m.id === modelId) ?? null,
    [catalog.data, modelId]
  );

  const currentOrderKey = useMemo(() => inputs.map((e) => e.id).join(','), [inputs]);
  useEffect(() => {
    if (orderRef.current && orderRef.current !== currentOrderKey) {
      if (/图\s*\d/.test(params.prompt)) setOrderHint(true);
    }
    orderRef.current = currentOrderKey;
  }, [currentOrderKey, params.prompt]);

  useLocalDraft(nodeId, params.prompt, (text) => {
    store.getState().setDraft(nodeId, { params: { ...params, prompt: text } });
    toast.push('已恢复离线期间未提交的提示词草稿', 'warn');
  });

  const flush = useCallback(async () => {
    if (debounceRef.current) {
      window.clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
    if (maxTimerRef.current) {
      window.clearTimeout(maxTimerRef.current);
      maxTimerRef.current = null;
    }
    await store.getState().flushNode(nodeId);
  }, [nodeId, store]);

  const scheduleSave = useCallback(() => {
    if (debounceRef.current) window.clearTimeout(debounceRef.current);
    debounceRef.current = window.setTimeout(() => {
      void flush();
    }, AUTOSAVE_IDLE_MS);
    if (!maxTimerRef.current) {
      maxTimerRef.current = window.setTimeout(() => {
        void flush();
      }, AUTOSAVE_MAX_MS);
    }
  }, [flush]);

  useEffect(() => {
    return () => {
      if (debounceRef.current) window.clearTimeout(debounceRef.current);
      if (maxTimerRef.current) window.clearTimeout(maxTimerRef.current);
      void store.getState().flushNode(nodeId);
    };
  }, [nodeId, store]);

  const updateParams = (patch: Partial<GenerateParams>) => {
    store.getState().setDraft(nodeId, { params: { ...params, ...patch } });
    scheduleSave();
  };

  const applyModel = (next: CatalogModel) => {
    const issues = incompatibleFields(params, next.capabilities, inputs.length);
    if (issues.length) {
      setModelIssues({ model: next, issues });
      return;
    }
    store.getState().setDraft(nodeId, { modelId: next.id });
    scheduleSave();
  };

  const fixModel = () => {
    if (!modelIssues) return;
    const next = modelIssues.model;
    const fixed: Partial<GenerateParams> = { ...params };
    const caps = next.capabilities;
    if (fixed.size && !caps.sizes.some((s) => s.id === fixed.size)) delete fixed.size;
    if (fixed.quality && !caps.quality.some((q) => q.id === fixed.quality)) delete fixed.quality;
    if ((fixed.count ?? 1) > caps.maxOutputs) fixed.count = caps.maxOutputs;
    if (fixed.negativePrompt && !caps.supportsNegativePrompt) delete fixed.negativePrompt;
    if (fixed.seed !== undefined && !caps.supportsSeed) delete fixed.seed;
    if (fixed.transparent && !caps.supportsTransparentBackground) delete fixed.transparent;
    store.getState().setDraft(nodeId, { modelId: next.id, params: fixed });
    scheduleSave();
    setModelIssues(null);
    toast.push('已切换模型并修正不兼容参数，原提示词草稿已保留', 'ok');
  };

  const reorder = async (edgeId: string, direction: -1 | 1) => {
    const ids = inputs.map((e) => e.id);
    const index = ids.indexOf(edgeId);
    const target = index + direction;
    if (index < 0 || target < 0 || target >= ids.length) return;
    const next = [...ids];
    next.splice(index, 1);
    next.splice(target, 0, edgeId);
    try {
      await store.getState().enqueue('edge.reorder', { targetId: nodeId, edgeIds: next }, {
        expectedRevs: { [nodeId]: node?.contentRev ?? 0 },
        label: '调整参考图顺序'
      });
    } catch {
      /* 错误已在顶部提示 */
    }
  };

  const removeInput = async (edgeId: string) => {
    try {
      await store.getState().enqueue('edge.remove', { edgeId }, {
        expectedRevs: { [edgeId]: edges.find((e) => e.id === edgeId)?.rev ?? 0 },
        label: '移除参考图'
      });
    } catch {
      /* 错误已在顶部提示 */
    }
  };

  const setEdgeMode = async (edgeId: string, mode: 'follow' | 'pinned', pinnedVersionId?: string | null) => {
    try {
      await store.getState().enqueue('edge.setMode', { edgeId, mode, pinnedVersionId: pinnedVersionId ?? null }, {
        expectedRevs: { [edgeId]: edges.find((e) => e.id === edgeId)?.rev ?? 0 },
        label: mode === 'pinned' ? '固定参考版本' : '跟随当前版本'
      });
    } catch {
      /* 错误已在顶部提示 */
    }
  };

  const pickVersion = async (sourceId: string, versionId: string) => {
    const used = inputs.map((e) => e.position);
    const position = used.length ? Math.max(...used) + 1 : 0;
    try {
      await store.getState().enqueue(
        'edge.connect',
        { id: crypto.randomUUID(), sourceId, targetId: nodeId, position, mode: 'pinned', pinnedVersionId: versionId },
        { expectedRevs: { [nodeId]: node?.contentRev ?? 0 }, label: '从项目选图' }
      );
      setPickerOpen(false);
    } catch {
      /* 错误已在顶部提示 */
    }
  };

  const price = model?.price;
  const estimate = price ? `${formatAmount(price.amount, price.currency)} × ${params.count ?? 1}` : '未知';

  if (!node) return null;

  const blocked = status?.kind === 'invalidConfig' || status?.kind === 'missingInput';

  return (
    <div className="shrink-0 border-t border-line bg-panel">
      <div className="flex items-center gap-2 px-3 py-1.5">
        <span className="text-[12px] font-medium text-ink">参数</span>
        {status && status.kind !== 'ok' ? (
          <Badge tone={status.kind === 'invalidConfig' ? 'danger' : 'warn'}>{status.reasons[0]?.message ?? status.kind}</Badge>
        ) : null}
        <button
          type="button"
          className="ml-auto rounded p-1 text-muted hover:text-ink"
          onClick={() => setCollapsed((v) => !v)}
          title={collapsed ? '展开参数面板' : '收起参数面板'}
        >
          {collapsed ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
        </button>
      </div>

      {collapsed ? null : (
        <div className="scroll-thin max-h-[42vh] overflow-y-auto px-3 pb-3">
          <div className="mb-3">
            <div className="mb-1 flex items-center gap-2">
              <span className="text-[12px] font-medium text-muted">参考图序列</span>
              <Button size="sm" variant="ghost" disabled={!canEdit} onClick={() => setPickerOpen(true)}>
                <Plus size={12} /> 从项目选图
              </Button>
              {orderHint ? <Badge tone="warn">参考图顺序已改变，提示词中的「图N」指向已变化</Badge> : null}
            </div>
            {inputs.length === 0 ? (
              <p className="text-[12px] text-faint">无参考图，将按文生图运行</p>
            ) : (
              <ul className="flex flex-col gap-1">
                {inputs.map((edge, index) => {
                  const source = displayNodes.find((n) => n.id === edge.sourceId);
                  const version = edge.pinnedVersionId
                    ? displayVersions.find((v) => v.id === edge.pinnedVersionId)
                    : displayVersions.find((v) => v.id === source?.currentVersionId);
                  return (
                    <li key={edge.id} className="flex items-center gap-2 rounded border border-line bg-canvas-2 px-2 py-1">
                      <span className="w-5 text-[12px] text-faint">{index + 1}</span>
                      <span className="min-w-0 flex-1 truncate text-[12px] text-ink">
                        {source?.name ?? '来源'}
                        {version ? <span className="ml-1 text-faint">v{version.number}</span> : null}
                      </span>
                      <button
                        type="button"
                        className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] ${edge.mode === 'pinned' ? 'bg-accent/15 text-accent' : 'bg-panel-2 text-muted'}`}
                        onClick={() => {
                          if (edge.mode === 'follow') {
                            const current = source?.currentVersionId ?? null;
                            if (!current) {
                              toast.push('来源节点还没有可用版本', 'warn');
                              return;
                            }
                            void setEdgeMode(edge.id, 'pinned', current);
                          } else {
                            void setEdgeMode(edge.id, 'follow');
                          }
                        }}
                        disabled={!canEdit}
                        title="切换跟随 / 固定版本"
                      >
                        {edge.mode === 'pinned' ? <Pin size={11} /> : <Link2 size={11} />}
                        {edge.mode === 'pinned' ? '固定' : '跟随'}
                      </button>
                      <button type="button" aria-label="上移" className="text-faint hover:text-ink" disabled={!canEdit || index === 0} onClick={() => void reorder(edge.id, -1)}>
                        <ChevronUp size={12} />
                      </button>
                      <button
                        type="button"
                        aria-label="下移"
                        className="text-faint hover:text-ink"
                        disabled={!canEdit || index === inputs.length - 1}
                        onClick={() => void reorder(edge.id, 1)}
                      >
                        <ChevronDown size={12} />
                      </button>
                      <button type="button" aria-label="移除" className="text-faint hover:text-danger" disabled={!canEdit} onClick={() => void removeInput(edge.id)}>
                        <X size={12} />
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          <div className="grid grid-cols-2 gap-3">
            <Field label="提示词" className="col-span-2">
              <TextArea
                value={params.prompt}
                rows={4}
                disabled={!canEdit}
                placeholder="描述你想要的画面，可用「图1」引用参考图顺序"
                onChange={(e) => updateParams({ prompt: e.target.value })}
                onBlur={() => void flush()}
              />
            </Field>

            {model?.capabilities.supportsNegativePrompt ? (
              <Field label="负面词" className="col-span-2">
                <TextArea
                  value={params.negativePrompt ?? ''}
                  rows={2}
                  disabled={!canEdit}
                  onChange={(e) => updateParams({ negativePrompt: e.target.value })}
                  onBlur={() => void flush()}
                />
              </Field>
            ) : null}

            <Field label="模型">
              <Select
                value={modelId ?? ''}
                disabled={!canEdit}
                onChange={(e) => {
                  const next = catalog.data?.models.find((m) => m.id === e.target.value);
                  if (next) applyModel(next);
                }}
              >
                <option value="">未选择模型</option>
                {(catalog.data?.models ?? []).map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.alias}（{m.channelName}）
                  </option>
                ))}
              </Select>
            </Field>

            <Field label="尺寸 / 比例">
              <Select
                value={params.size ?? ''}
                disabled={!canEdit || !model}
                onChange={(e) => updateParams({ size: e.target.value || undefined })}
                onBlur={() => void flush()}
              >
                <option value="">默认</option>
                {(model?.capabilities.sizes ?? []).map((size) => (
                  <option key={size.id} value={size.id}>
                    {size.label}
                  </option>
                ))}
              </Select>
            </Field>

            {model && model.capabilities.quality.length ? (
              <Field label="质量">
                <Select
                  value={params.quality ?? ''}
                  disabled={!canEdit}
                  onChange={(e) => updateParams({ quality: e.target.value || undefined })}
                  onBlur={() => void flush()}
                >
                  <option value="">默认</option>
                  {model.capabilities.quality.map((q) => (
                    <option key={q.id} value={q.id}>
                      {q.label}
                    </option>
                  ))}
                </Select>
              </Field>
            ) : null}

            <Field label="张数">
              <TextInput
                type="number"
                min={1}
                max={model?.capabilities.maxOutputs ?? 4}
                value={params.count ?? 1}
                disabled={!canEdit}
                onChange={(e) => updateParams({ count: Number(e.target.value) || 1 })}
                onBlur={() => void flush()}
              />
            </Field>

            {model?.capabilities.supportsSeed ? (
              <Field label="seed">
                <TextInput
                  type="number"
                  value={params.seed ?? ''}
                  disabled={!canEdit}
                  onChange={(e) => updateParams({ seed: e.target.value ? Number(e.target.value) : undefined })}
                  onBlur={() => void flush()}
                />
              </Field>
            ) : null}

            <div className="col-span-2 flex items-center gap-3">
              <span className="text-[12px] text-muted">预计消耗</span>
              <span className="text-[12px] text-ink">{estimate}</span>
              {price ? <span className="text-[11px] text-faint">按 {price.unit === 'image' ? '每张' : '每次请求'} 计费</span> : null}
              {model?.dataTransferNote ? (
                <span className="text-[11px] text-faint" title="外发提示">
                  {model.dataTransferNote}
                </span>
              ) : null}
            </div>

            <div className="col-span-2 flex items-center gap-2">
              <Button
                variant="primary"
                size="md"
                disabled={!canEdit || blocked || !model}
                onClick={() => onRun(nodeId)}
                title={blocked ? '当前配置不可运行，请先修正' : '生成图片'}
              >
                <Play size={13} /> 生成
              </Button>
              {blocked ? (
                <span className="inline-flex items-center gap-1 text-[12px] text-warn">
                  <AlertTriangle size={12} /> {status?.reasons[0]?.message ?? '配置不可运行'}
                </span>
              ) : null}
            </div>
          </div>
        </div>
      )}

      <Modal
        open={modelIssues !== null}
        onOpenChange={(open) => {
          if (!open) setModelIssues(null);
        }}
        title="该模型与当前参数不兼容"
        description="已保留原参数草稿，请明确修正后再切换模型。"
        footer={
          <>
            <Button onClick={() => setModelIssues(null)}>取消切换</Button>
            <Button variant="primary" onClick={fixModel}>
              修正并切换
            </Button>
          </>
        }
      >
        <ul className="flex flex-col gap-1.5">
          {(modelIssues?.issues ?? []).map((issue) => (
            <li key={issue.field} className="flex items-center gap-2 text-[12px] text-warn">
              <AlertTriangle size={12} />
              {issue.message}
            </li>
          ))}
        </ul>
      </Modal>

      <Modal open={pickerOpen} onOpenChange={setPickerOpen} title="从项目选图" description="选择来源节点的具体版本，添加后默认固定该版本。">
        <div className="scroll-thin max-h-[420px] overflow-y-auto">
          {displayNodes
            .filter((n) => (n.type === 'asset' || n.type === 'generate') && !n.deletedAt)
            .map((n) => {
              const version = displayVersions.find((v) => v.id === n.currentVersionId);
              return (
                <button
                  key={n.id}
                  type="button"
                  className="mb-1 flex w-full items-center gap-2 rounded border border-line bg-canvas-2 px-2 py-1.5 text-left hover:border-accent-dim"
                  disabled={!version}
                  onClick={() => version && void pickVersion(n.id, version.id)}
                >
                  {version ? (
                    <img src={version.thumbUrl} alt="" className="h-8 w-8 rounded object-cover" />
                  ) : (
                    <span className="flex h-8 w-8 items-center justify-center rounded bg-panel-3 text-faint">
                      <ImageIcon size={12} />
                    </span>
                  )}
                  <span className="flex-1 truncate text-[12px] text-ink">{n.name}</span>
                  <span className="text-[11px] text-faint">{version ? `v${version.number}` : '无版本'}</span>
                </button>
              );
            })}
        </div>
      </Modal>
    </div>
  );
}
