import {
  AlertTriangle, ChevronLeft, ChevronRight, ImageIcon, Link2, Loader2, Pin, Plus, Sparkles, X
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ACTIVE_JOB_STATUSES, type CatalogModel, type EdgeDTO, type GenerateParams } from '@aiw/contracts';
import { getReferenceImageLimit, incompatibleFields } from '@aiw/domain';
import { useCanvasStore } from '../state/canvas';
import { formatAmount } from '../lib/format';
import { modelEdit } from '../lib/model';
import { VersionStrip } from './VersionStrip';
import { Badge, Button, Field, Modal, Select, TextArea, TextInput, useToast } from './ui';
import { useLocalDraft } from '../hooks/useLocalDraft';

interface ParamPanelProps {
  nodeId: string;
  canEdit: boolean;
  canRun: boolean;
  submitting: boolean;
  models: CatalogModel[];
  catalogPending: boolean;
  catalogError: boolean;
  onRetryCatalog: () => void;
  onRun: (nodeId: string) => void;
}

const AUTOSAVE_IDLE_MS = 600;
const AUTOSAVE_MAX_MS = 3000;

export function ParamPanel({
  nodeId, canEdit, canRun, submitting, models, catalogPending, catalogError, onRetryCatalog, onRun
}: ParamPanelProps) {
  const toast = useToast();
  const [pickerOpen, setPickerOpen] = useState(false);
  const [modelIssues, setModelIssues] = useState<{ model: CatalogModel; issues: Array<{ field: string; message: string }> } | null>(null);
  const [orderHint, setOrderHint] = useState(false);

  const { nodes, edges, versions } = useCanvasStore((state) => state.display);
  const status = useCanvasStore((state) => state.statuses[nodeId]);
  const job = useCanvasStore((state) => state.jobs.find((item) => item.nodeId === nodeId && ACTIVE_JOB_STATUSES.includes(item.status)));
  const node = nodes.find((item) => item.id === nodeId);
  const params = (node?.params ?? { prompt: '', count: 1 }) as GenerateParams;
  const model = models.find((item) => item.id === node?.modelId);
  const caps = model?.capabilities;
  const count = params.count ?? 1;
  const inputs = useMemo(() => edges.filter((edge) => edge.targetId === nodeId && !edge.deletedAt)
    .sort((a, b) => a.position - b.position), [edges, nodeId]);
  const maxReferences = getReferenceImageLimit({}, caps);
  const referenceLimit = getReferenceImageLimit(params, caps);
  const canAddReference = canRun && inputs.length < referenceLimit;
  const orderKey = inputs.map((edge) => edge.id).join(',');
  const orderRef = useRef('');

  useEffect(() => {
    if (orderRef.current && orderRef.current !== orderKey && /图\s*\d/.test(params.prompt)) setOrderHint(true);
    orderRef.current = orderKey;
  }, [orderKey, params.prompt]);

  const store = useCanvasStore;
  const timer = useRef<number | null>(null);
  const maxTimer = useRef<number | null>(null);
  const flush = useCallback(() => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    if (maxTimer.current !== null) window.clearTimeout(maxTimer.current);
    timer.current = maxTimer.current = null;
    return store.getState().flushNode(nodeId);
  }, [nodeId, store]);

  useEffect(() => () => { void flush(); }, [flush]);

  const scheduleSave = () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => void flush(), AUTOSAVE_IDLE_MS);
    maxTimer.current ??= window.setTimeout(() => void flush(), AUTOSAVE_MAX_MS);
  };

  const updateParams = (patch: Partial<GenerateParams>) => {
    const current = store.getState().display.nodes.find((item) => item.id === nodeId);
    if (!current || !canEdit) return;
    const params = Object.fromEntries(Object.entries(patch).map(([key, value]) => [key, value ?? null]));
    store.getState().setDraft(nodeId, { params });
    scheduleSave();
  };

  useLocalDraft(nodeId, params.prompt, (prompt) => {
    if (!canEdit) return;
    updateParams({ prompt });
    toast.push('已恢复提示词草稿', 'warn');
  });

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
    const { changes, issues } = modelEdit(params, next, inputs.length);
    if (issues.some((issue) => issue.field === 'inputs')) {
      toast.push('请先调整参考图，再切换模型', 'warn');
      return;
    }
    store.getState().setDraft(nodeId, { modelId: next.id, params: changes });
    scheduleSave();
    setModelIssues(null);
  };

  const changeReference = async (
    type: 'edge.reorder' | 'edge.remove' | 'edge.setMode',
    payload: Record<string, unknown>,
    expectedRevs: Record<string, number>
  ) => {
    if (!canRun) return false;
    try {
      await store.getState().enqueue(type, payload, { expectedRevs, label: '更新参考图' });
      return true;
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '参考图更新失败', 'danger');
      return false;
    }
  };

  const reorder = (index: number, direction: -1 | 1) => {
    const ids = inputs.map((edge) => edge.id);
    const other = index + direction;
    if (other < 0 || other >= ids.length || !node) return;
    [ids[index], ids[other]] = [ids[other]!, ids[index]!];
    void changeReference('edge.reorder', { targetId: nodeId, edgeIds: ids }, { [nodeId]: node.contentRev });
  };

  const togglePin = (edge: EdgeDTO, versionId: string | null) => {
    const mode = edge.mode === 'pinned' ? 'follow' : 'pinned';
    if (mode === 'pinned' && !versionId) return toast.push('来源节点还没有可用版本', 'warn');
    void changeReference('edge.setMode', { edgeId: edge.id, mode, pinnedVersionId: mode === 'pinned' ? versionId : null }, { [edge.id]: edge.rev });
  };

  const pickSource = async (sourceId: string) => {
    if (!canAddReference || !(await flush())) return;
    const error = await store.getState().connectNodes(sourceId, nodeId);
    if (error) toast.push(error, 'warn');
    else setPickerOpen(false);
  };

  if (!node) return null;

  const blocked = status && ['invalidConfig', 'missingInput'].includes(status.kind);
  const runEnabled = canRun && Boolean(model && params.prompt?.trim()) && !blocked && !submitting && !job;
  const estimate = model?.price && model.protocol !== 'mock'
    ? formatAmount(String(Number(model.price.amount) * (model.price.unit === 'image' ? count : 1)), model.price.currency)
    : null;
  const buttonLabel = submitting ? '正在提交' : job?.status === 'unknown' ? '结果待核对' : job?.status === 'queued' ? '排队中' : job ? '生成中' : node.currentVersionId ? '重新生成' : '生成';
  const choices = nodes.filter((item) => item.id !== nodeId && !item.deletedAt && item.currentVersionId &&
    !inputs.some((edge) => edge.sourceId === item.id));
  const advanced = caps && (caps.quality.length > 0 || caps.supportsNegativePrompt || caps.supportsSeed || caps.supportsTransparentBackground);

  return (
    <section
      aria-label="生图参数"
      className="scroll-thin h-full overflow-y-auto px-3 pb-3 pt-2 sm:px-4"
      onKeyDown={(event) => {
        if (event.key !== 'Enter' || (!event.ctrlKey && !event.metaKey) || event.nativeEvent.isComposing || event.defaultPrevented) return;
        event.preventDefault();
        if (runEnabled) onRun(nodeId);
      }}
    >
      {node.nextVersion > 1 && <VersionStrip node={node} editable={canRun} />}
      {status && status.kind !== 'ok' && status.kind !== 'needsGenerate' && models.length > 0 && (
        <p className={`mb-1.5 text-[11px] ${blocked ? 'text-warn' : 'text-muted'}`}>
          {status.kind === 'upstreamChainIncomplete' ? '将使用上游当前选中的图片' : status.reasons[0]?.message}
        </p>
      )}
        <div>
          <div className="mb-2 flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="text-[12px] font-medium text-muted">参考图 {inputs.length}/{referenceLimit}</span>
            <Button size="sm" variant="ghost" disabled={!canAddReference} onClick={() => setPickerOpen(true)}>
              <Plus size={13} /> 从项目选图
            </Button>
            {maxReferences > 0 && <label className="ml-auto flex shrink-0 items-center gap-1.5 whitespace-nowrap text-[11px] text-muted">
              上限
              <Select
                aria-label="参考图上限"
                className="h-7 w-auto min-w-14 py-0 text-[12px]"
                value={referenceLimit}
                disabled={!canRun || inputs.length > maxReferences}
                onChange={(event) => {
                  updateParams({ referenceLimit: Number(event.target.value) });
                  void flush();
                }}
              >
                {Array.from({ length: maxReferences }, (_, index) => index + 1).map((limit) => (
                  <option key={limit} value={limit} disabled={limit < inputs.length}>{limit} 张</option>
                ))}
              </Select>
            </label>}
            {orderHint ? <Badge tone="warn">参考图顺序已改变，请核对提示词中的编号</Badge> : null}
          </div>
          {inputs.length ? (
            <ul className="mb-3 flex flex-wrap gap-1.5">
              {inputs.map((edge, index) => {
                const source = nodes.find((item) => item.id === edge.sourceId);
                const versionId = edge.mode === 'pinned' ? edge.pinnedVersionId : source?.currentVersionId ?? null;
                const version = versions.find((item) => item.id === versionId);
                return (
                  <li key={edge.id} className="flex min-w-0 max-w-full items-center gap-1.5 rounded-lg border border-line bg-canvas-2 p-1">
                    {version ? <img src={version.thumbUrl} alt="" className="size-8 rounded object-cover" /> : <span className="grid size-8 place-items-center text-faint"><ImageIcon size={14} /></span>}
                    <span className="max-w-24 truncate text-[11px] text-muted" title={source?.name}>图{index + 1} · {source?.name ?? '来源'}{version ? ' v' + version.number : ''}</span>
                    <Button size="sm" variant="ghost" aria-label={edge.mode === 'pinned' ? '切换为跟随' : '固定版本'} title={edge.mode === 'pinned' ? '已固定版本' : '跟随来源节点'} disabled={!canRun} onClick={() => togglePin(edge, versionId)}>
                      {edge.mode === 'pinned' ? <Pin size={12} className="text-accent" /> : <Link2 size={12} />}
                    </Button>
                    <Button size="sm" variant="ghost" aria-label="参考图前移" disabled={!canRun || index === 0} onClick={() => reorder(index, -1)}><ChevronLeft size={13} /></Button>
                    <Button size="sm" variant="ghost" aria-label="参考图后移" disabled={!canRun || index === inputs.length - 1} onClick={() => reorder(index, 1)}><ChevronRight size={13} /></Button>
                    <Button size="sm" variant="ghost" aria-label="移除参考图" disabled={!canRun} onClick={() => void changeReference('edge.remove', { edgeId: edge.id }, { [edge.id]: edge.rev })}><X size={13} /></Button>
                  </li>
                );
              })}
            </ul>
          ) : null}

          <TextArea
            aria-label="提示词"
            data-reference-node={nodeId}
            value={params.prompt}
            rows={3}
            maxLength={4000}
            disabled={!canEdit}
            placeholder="描述想生成的画面。可用「图1」引用参考图。"
            className="block min-h-20 resize-y border-line-2 bg-canvas-2 px-3 py-2"
            onChange={(event) => updateParams({ prompt: event.target.value })}
            onBlur={() => void flush()}
          />

          <div className="sticky bottom-0 z-10 mt-2.5 flex flex-wrap items-end gap-2 bg-panel py-1">
            <Field label="模型" className="min-w-40 flex-[1.25]">
              <Select aria-label="模型" value={model?.id ?? ''} disabled={!canEdit || !models.length} onChange={(event) => {
                const next = models.find((item) => item.id === event.target.value);
                if (next) applyModel(next);
              }}>
                <option value="" disabled>{catalogPending ? '读取模型中…' : catalogError ? '读取失败' : !models.length ? '暂无可用模型' : '选择模型'}</option>
                {models.map((item) => <option key={item.id} value={item.id}>{item.alias} · {item.channelName}</option>)}
              </Select>
            </Field>
            <Field label="尺寸 / 比例" className="min-w-28 flex-1">
              <Select aria-label="尺寸 / 比例" value={params.size ?? ''} disabled={!canEdit || !caps} onChange={(event) => updateParams({ size: event.target.value || undefined })} onBlur={() => void flush()}>
                <option value="">默认尺寸</option>
                {caps?.sizes.map((size) => <option key={size.id} value={size.id}>{size.label}</option>)}
              </Select>
            </Field>
            <Field label="张数" className="w-16">
              <Select aria-label="张数" value={count} disabled={!canEdit || !caps} onChange={(event) => updateParams({ count: Number(event.target.value) })} onBlur={() => void flush()}>
                {Array.from({ length: Math.max(count, caps?.maxOutputs ?? 1) }, (_, index) => index + 1).map((value) => (
                  <option key={value} value={value} disabled={value > (caps?.maxOutputs ?? 1)}>{value} 张</option>
                ))}
              </Select>
            </Field>
            <Button variant="primary" disabled={!runEnabled} onClick={() => onRun(nodeId)} className="h-8 min-w-24">
              {submitting || (job && job.status !== 'unknown') ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />}
              {buttonLabel}
            </Button>
          </div>

          <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted">
            {catalogError ? <Button size="sm" variant="ghost" onClick={onRetryCatalog}>重新读取模型</Button> : !catalogPending && !models.length ? <span className="text-warn">在顶部「模型与 API」中添加生图模型。</span> : (
              <span title={model?.dataTransferNote}>{model?.protocol === 'mock' ? '本地模拟模型 · 无真实费用' : estimate ? '预计消耗 ' + estimate : model?.dataTransferNote}</span>
            )}
            <span title="使用键盘运行生图">Ctrl / ⌘ + Enter</span>
          </div>

          {advanced ? (
            <details className="mt-2 border-t border-line pt-1.5 text-[12px] text-muted">
              <summary className="cursor-pointer py-0.5">更多参数</summary>
              <div className="mt-2 grid grid-cols-2 items-end gap-2">
                {caps.quality.length ? (
                  <Field label="质量">
                    <Select value={params.quality ?? ''} disabled={!canEdit} onChange={(event) => updateParams({ quality: event.target.value || undefined })} onBlur={() => void flush()}>
                      <option value="">默认质量</option>
                      {caps.quality.map((quality) => <option key={quality.id} value={quality.id}>{quality.label}</option>)}
                    </Select>
                  </Field>
                ) : null}
                {caps.supportsSeed ? (
                  <Field label="随机种子">
                    <TextInput type="number" value={params.seed ?? ''} disabled={!canEdit} onChange={(event) => updateParams({ seed: event.target.value ? Number(event.target.value) : undefined })} onBlur={() => void flush()} />
                  </Field>
                ) : null}
                {caps.supportsNegativePrompt ? (
                  <Field label="负面提示词" className="col-span-2">
                    <TextArea rows={2} maxLength={2000} value={params.negativePrompt ?? ''} disabled={!canEdit} onChange={(event) => updateParams({ negativePrompt: event.target.value })} onBlur={() => void flush()} />
                  </Field>
                ) : null}
                {caps.supportsTransparentBackground ? (
                  <label className="flex items-center gap-2">
                    <input type="checkbox" checked={params.transparent ?? false} disabled={!canEdit} onChange={(event) => updateParams({ transparent: event.target.checked })} /> 透明背景
                  </label>
                ) : null}
              </div>
            </details>
          ) : null}
        </div>

      <Modal
        open={modelIssues !== null}
        onOpenChange={(open) => { if (!open) setModelIssues(null); }}
        title="切换模型"
        description="这个模型需要调整以下参数。"
        footer={<><Button onClick={() => setModelIssues(null)}>取消</Button><Button variant="primary" onClick={fixModel}>调整并切换</Button></>}
      >
        <ul className="flex flex-col gap-1.5">
          {modelIssues?.issues.map((issue) => <li key={issue.field} className="flex items-center gap-2 text-warn"><AlertTriangle size={13} /> {issue.message}</li>)}
        </ul>
      </Modal>

      <Modal open={pickerOpen} onOpenChange={setPickerOpen} title="从项目选图" description="参考图会跟随来源节点的当前输出，可点击链条图标固定版本。">
        <div className="scroll-thin max-h-96 overflow-y-auto">
          {choices.length ? choices.map((item) => {
            const version = versions.find((entry) => entry.id === item.currentVersionId);
            if (!version) return null;
            return (
              <button type="button" key={item.id} className="mb-1 flex w-full items-center gap-2 rounded-lg border border-line bg-canvas-2 px-2 py-1.5 text-left hover:border-accent-dim" onClick={() => void pickSource(item.id)}>
                <img src={version.thumbUrl} alt="" className="size-9 rounded object-cover" />
                <span className="min-w-0 flex-1 truncate text-ink">{item.name}</span>
                <span className="text-[11px] text-muted">v{version.number}</span>
              </button>
            );
          }) : <p className="py-4 text-center text-muted">画布上没有可添加的图片。可以粘贴图片后连线。</p>}
        </div>
      </Modal>
    </section>
  );
}
