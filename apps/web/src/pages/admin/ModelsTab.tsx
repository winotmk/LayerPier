import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Play } from 'lucide-react';
import { useState } from 'react';
import type { AdminChannel, AdminModel, ModelCapabilities } from '@aiw/contracts';
import { api } from '../../lib/api';
import { Badge, Button, EmptyState, Field, Modal, Select, TextArea, TextInput, useToast } from '../../components/ui';

const DEFAULT_CAPABILITIES: ModelCapabilities = {
  textToImage: true,
  imageToImage: false,
  maxReferenceImages: 0,
  allowedFormats: ['png', 'jpeg', 'webp'],
  sizes: [{ id: '1024x1024', label: '1024x1024', width: 1024, height: 1024 }],
  quality: [],
  maxOutputs: 1,
  supportsSeed: false,
  supportsNegativePrompt: false,
  supportsTransparentBackground: false,
  requiresExactSize: false,
  fitPolicy: 'scale'
};

function parsePairs(value: string): Array<{ id: string; label: string }> {
  return value
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const index = line.indexOf('=');
      if (index < 0) return { id: line, label: line };
      return { id: line.slice(0, index).trim(), label: line.slice(index + 1).trim() };
    });
}

function CapabilityEditor({ caps, onChange }: { caps: ModelCapabilities; onChange: (next: ModelCapabilities) => void }) {
  return (
    <div className="grid grid-cols-2 gap-2">
      <label className="flex items-center gap-2 text-[12px] text-ink">
        <input type="checkbox" checked={caps.textToImage} onChange={(e) => onChange({ ...caps, textToImage: e.target.checked })} />
        支持文生图
      </label>
      <label className="flex items-center gap-2 text-[12px] text-ink">
        <input type="checkbox" checked={caps.imageToImage} onChange={(e) => onChange({ ...caps, imageToImage: e.target.checked })} />
        支持参考图
      </label>
      <Field label="最大参考图数">
        <TextInput
          type="number"
          min={0}
          max={8}
          value={caps.maxReferenceImages}
          onChange={(e) => onChange({ ...caps, maxReferenceImages: Number(e.target.value) })}
        />
      </Field>
      <Field label="单次最大输出">
        <TextInput
          type="number"
          min={1}
          max={4}
          value={caps.maxOutputs}
          onChange={(e) => onChange({ ...caps, maxOutputs: Number(e.target.value) })}
        />
      </Field>
      <label className="flex items-center gap-2 text-[12px] text-ink">
        <input type="checkbox" checked={caps.supportsSeed} onChange={(e) => onChange({ ...caps, supportsSeed: e.target.checked })} />
        支持 seed
      </label>
      <label className="flex items-center gap-2 text-[12px] text-ink">
        <input
          type="checkbox"
          checked={caps.supportsNegativePrompt}
          onChange={(e) => onChange({ ...caps, supportsNegativePrompt: e.target.checked })}
        />
        支持负面提示词
      </label>
      <label className="flex items-center gap-2 text-[12px] text-ink">
        <input
          type="checkbox"
          checked={caps.supportsTransparentBackground}
          onChange={(e) => onChange({ ...caps, supportsTransparentBackground: e.target.checked })}
        />
        支持透明背景
      </label>
      <label className="flex items-center gap-2 text-[12px] text-ink">
        <input
          type="checkbox"
          checked={caps.requiresExactSize}
          onChange={(e) => onChange({ ...caps, requiresExactSize: e.target.checked })}
        />
        需要精确尺寸
      </label>
      <Field label="缩放策略">
        <Select value={caps.fitPolicy} onChange={(e) => onChange({ ...caps, fitPolicy: e.target.value as 'scale' | 'pad' })}>
          <option value="scale">缩放</option>
          <option value="pad">补边</option>
        </Select>
      </Field>
      <Field label="允许格式" hint="逗号分隔">
        <TextInput
          value={caps.allowedFormats.join(',')}
          onChange={(e) =>
            onChange({
              ...caps,
              allowedFormats: e.target.value
                .split(',')
                .map((v) => v.trim())
                .filter((v): v is 'png' | 'jpeg' | 'webp' => v === 'png' || v === 'jpeg' || v === 'webp')
            })
          }
        />
      </Field>
      <Field label="尺寸列表" hint="每行一个 id=label" className="col-span-2">
        <TextArea
          rows={3}
          value={caps.sizes.map((s) => s.id + '=' + s.label).join('\n')}
          onChange={(e) => onChange({ ...caps, sizes: parsePairs(e.target.value) })}
        />
      </Field>
      <Field label="质量档位" hint="每行一个 id=label" className="col-span-2">
        <TextArea
          rows={2}
          value={caps.quality.map((q) => q.id + '=' + q.label).join('\n')}
          onChange={(e) => onChange({ ...caps, quality: parsePairs(e.target.value) })}
        />
      </Field>
    </div>
  );
}

export function ModelsTab() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState<AdminModel | null>(null);
  const [creating, setCreating] = useState(false);
  const [caps, setCaps] = useState<ModelCapabilities>(DEFAULT_CAPABILITIES);
  const [alias, setAlias] = useState('');
  const [externalId, setExternalId] = useState('');
  const [channelId, setChannelId] = useState('');
  const [priceAmount, setPriceAmount] = useState('');
  const [priceCurrency, setPriceCurrency] = useState('CNY');
  const [testPrompt, setTestPrompt] = useState('一只猫');
  const [paidConfirmed, setPaidConfirmed] = useState(false);

  const modelsQuery = useQuery<AdminModel[]>({
    queryKey: ['admin', 'models'],
    queryFn: () => api.get<AdminModel[]>('/admin/models'),
    retry: false
  });

  const channelsQuery = useQuery<AdminChannel[]>({
    queryKey: ['admin', 'channels'],
    queryFn: () => api.get<AdminChannel[]>('/admin/channels'),
    retry: false
  });

  const invalidate = () => queryClient.invalidateQueries({ queryKey: ['admin'] });

  const patchModel = useMutation({
    mutationFn: ({ id, body }: { id: string; body: Record<string, unknown> }) => api.patch(`/admin/models/${id}`, body),
    onSuccess: async () => {
      setEditing(null);
      await invalidate();
    },
    onError: (e) => toast.push(e instanceof Error ? e.message : '更新失败', 'danger')
  });

  const createModel = useMutation({
    mutationFn: (body: unknown) => api.post<AdminModel>('/admin/models', body),
    onSuccess: async () => {
      setCreating(false);
      setAlias('');
      setExternalId('');
      setChannelId('');
      await invalidate();
    },
    onError: (e) => toast.push(e instanceof Error ? e.message : '创建失败', 'danger')
  });

  const testModel = useMutation({
    mutationFn: ({ id, paid }: { id: string; paid: boolean }) => api.post(`/admin/models/${id}/test`, { prompt: testPrompt, paidConfirmed: paid }),
    onSuccess: () => toast.push('已提交测试任务', 'ok'),
    onError: (e) => toast.push(e instanceof Error ? e.message : '测试失败', 'danger')
  });

  const publishModel = useMutation({
    mutationFn: (id: string) => api.post(`/admin/models/${id}/publish`),
    onSuccess: async () => {
      toast.push('已发布，在线端会刷新模型目录', 'ok');
      await invalidate();
    },
    onError: (e) => toast.push(e instanceof Error ? e.message : '发布失败', 'danger')
  });

  const models = modelsQuery.data ?? [];

  return (
    <div>
      <div className="mb-3 flex items-center gap-3">
        <h2 className="text-[14px] font-semibold text-ink">模型</h2>
        <Button
          variant="primary"
          size="sm"
          onClick={() => {
            setCaps(DEFAULT_CAPABILITIES);
            setCreating(true);
          }}
        >
          新建模型
        </Button>
      </div>

      {modelsQuery.isError ? (
        <EmptyState title="接口暂不可用" hint="GET /api/v1/admin/models 尚未实现或返回异常，模型配置无法在此查看。" />
      ) : null}

      {!modelsQuery.isError ? (
        <div className="panel overflow-hidden rounded-lg">
          <table className="w-full text-left text-[12px]">
            <thead className="bg-panel-2 text-muted">
              <tr>
                <th className="px-3 py-2 font-medium">别名</th>
                <th className="px-3 py-2 font-medium">渠道</th>
                <th className="px-3 py-2 font-medium">上游模型 ID</th>
                <th className="px-3 py-2 font-medium">状态</th>
                <th className="px-3 py-2 font-medium">操作</th>
              </tr>
            </thead>
            <tbody>
              {models.map((model) => (
                <tr key={model.id} className="border-t border-line">
                  <td className="px-3 py-2 text-ink">{model.alias}</td>
                  <td className="px-3 py-2 text-muted">{model.channelName}</td>
                  <td className="px-3 py-2 text-muted">{model.externalId}</td>
                  <td className="px-3 py-2">
                    <Badge tone={model.enabled ? 'ok' : 'neutral'}>{model.enabled ? '启用' : '停用'}</Badge>
                    <Badge tone={model.published ? 'accent' : 'neutral'} className="ml-1">
                      {model.published ? '已发布' : '未发布'}
                    </Badge>
                    {model.referenced ? <span className="ml-1 text-[11px] text-faint">已被引用</span> : null}
                  </td>
                  <td className="px-3 py-2">
                    <div className="flex items-center gap-1">
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          setEditing(model);
                          setCaps(model.capabilities);
                        }}
                      >
                        能力
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => testModel.mutate({ id: model.id, paid: paidConfirmed })}>
                        <Play size={11} /> 试生成
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => publishModel.mutate(model.id)}>
                        发布
                      </Button>
                    </div>
                  </td>
                </tr>
              ))}
              {!models.length ? (
                <tr>
                  <td colSpan={5} className="px-3 py-6 text-center text-faint">
                    还没有模型。
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      ) : null}

      <div className="panel mt-4 rounded-lg p-3">
        <p className="mb-2 text-[12px] font-medium text-muted">模型测试</p>
        <div className="flex flex-wrap items-end gap-2">
          <Field label="测试提示词" className="min-w-[220px] flex-1">
            <TextInput value={testPrompt} onChange={(e) => setTestPrompt(e.target.value)} />
          </Field>
          <label className="flex items-center gap-2 pb-1.5 text-[12px] text-warn">
            <input type="checkbox" checked={paidConfirmed} onChange={(e) => setPaidConfirmed(e.target.checked)} />
            我确认该测试可能产生真实费用
          </label>
        </div>
      </div>

      <Modal
        open={creating}
        onOpenChange={setCreating}
        title="新建模型"
        wide
        footer={
          <>
            <Button onClick={() => setCreating(false)}>取消</Button>
            <Button
              variant="primary"
              disabled={!alias.trim() || !externalId.trim() || !channelId || createModel.isPending}
              onClick={() =>
                createModel.mutate({
                  channelId,
                  alias: alias.trim(),
                  externalId: externalId.trim(),
                  capabilities: caps,
                  defaults: {},
                  ...(priceAmount.trim() ? { price: { amount: priceAmount.trim(), currency: priceCurrency, unit: 'image' } } : {})
                })
              }
            >
              创建
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-2">
          <Field label="渠道">
            <Select value={channelId} onChange={(e) => setChannelId(e.target.value)}>
              <option value="">选择渠道</option>
              {(channelsQuery.data ?? []).map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="业务别名">
            <TextInput value={alias} onChange={(e) => setAlias(e.target.value)} placeholder="例如：概念图主力" />
          </Field>
          <Field label="上游模型 ID">
            <TextInput value={externalId} onChange={(e) => setExternalId(e.target.value)} placeholder="例如：gpt-image-1" />
          </Field>
          <div className="grid grid-cols-2 gap-2">
            <Field label="单价">
              <TextInput value={priceAmount} onChange={(e) => setPriceAmount(e.target.value)} placeholder="0.00" />
            </Field>
            <Field label="币种">
              <TextInput value={priceCurrency} onChange={(e) => setPriceCurrency(e.target.value)} />
            </Field>
          </div>
          <CapabilityEditor caps={caps} onChange={setCaps} />
        </div>
      </Modal>

      <Modal
        open={editing !== null}
        onOpenChange={(open) => {
          if (!open) setEditing(null);
        }}
        title="编辑模型能力"
        wide
        footer={
          <>
            <Button onClick={() => setEditing(null)}>取消</Button>
            <Button variant="primary" onClick={() => editing && patchModel.mutate({ id: editing.id, body: { capabilities: caps } })}>
              保存草稿
            </Button>
          </>
        }
      >
        <CapabilityEditor caps={caps} onChange={setCaps} />
      </Modal>
    </div>
  );
}
