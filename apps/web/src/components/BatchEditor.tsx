import { Play, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { ACTIVE_JOB_STATUSES, type CatalogModel, type GenerateParams, type NodeDTO, type NodeEdit } from '@aiw/contracts';
import { getReferenceImageLimit } from '@aiw/domain';
import { modelEdit } from '../lib/model';
import { useCanvasStore } from '../state/canvas';
import { useWorkbench } from './canvas/context';
import { Button, Field, Select, TextArea, TextInput, useToast } from './ui';

function commonValue(values: Array<string | number | undefined | null>) {
  return values.every((value) => value === values[0]) ? String(values[0] ?? '') : 'mixed';
}

export function BatchEditor({ nodes, models, editable }: { nodes: NodeDTO[]; models: CatalogModel[]; editable: boolean }) {
  const toast = useToast();
  const actions = useWorkbench();
  const edges = useCanvasStore((s) => s.display.edges);
  const jobs = useCanvasStore((s) => s.jobs);
  const statuses = useCanvasStore((s) => s.statuses);
  const [name, setName] = useState('');
  const [text, setText] = useState('');
  const [saving, setSaving] = useState(false);
  const ids = nodes.map((node) => node.id);
  const type = nodes.every((node) => node.type === nodes[0]?.type) ? nodes[0]?.type : null;
  const inputCounts = nodes.map((node) => edges.filter((edge) => !edge.deletedAt && edge.targetId === node.id).length);
  const selectedModels = nodes.map((node) => models.find((model) => model.id === node.modelId));
  const maxReferences = Math.min(...selectedModels.map((model) => getReferenceImageLimit({}, model?.capabilities)));
  const sizes = selectedModels[0]?.capabilities.sizes.filter((size) =>
    selectedModels.every((model) => model?.capabilities.sizes.some((entry) => entry.id === size.id))) ?? [];
  const qualities = selectedModels[0]?.capabilities.quality.filter((quality) =>
    selectedModels.every((model) => model?.capabilities.quality.some((entry) => entry.id === quality.id))) ?? [];
  const maxOutputs = Math.min(...selectedModels.map((model) => model?.capabilities.maxOutputs ?? 1));
  const runnable = nodes.filter((node) => node.type === 'generate' && String(node.params.prompt ?? '').trim() &&
    !['invalidConfig', 'missingInput'].includes(statuses[node.id]?.kind ?? '') &&
    !actions.submittingNodes.has(node.id) && !jobs.some((job) => job.nodeId === node.id && ACTIVE_JOB_STATUSES.includes(job.status)));

  const save = async (edits: NodeEdit[]) => {
    if (saving || !editable) return;
    setSaving(true);
    try {
      const store = useCanvasStore.getState();
      const flushed = await Promise.all(ids.map((id) => store.flushNode(id)));
      if (!flushed.every(Boolean)) throw new Error('部分节点有未保存的修改，请先检查');
      if (useCanvasStore.getState().projectId !== store.projectId) return;
      await store.enqueue('node.edit', { edits }, { label: '批量编辑节点' });
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '批量编辑失败', 'danger');
    } finally {
      setSaving(false);
    }
  };

  const changeParams = (params: NodeEdit['params']) => void save(ids.map((nodeId) => ({ nodeId, params })));
  const changeModel = (modelId: string) => {
    const model = models.find((entry) => entry.id === modelId);
    if (!model) return;
    const changes = nodes.map((node, index) => modelEdit(node.params as GenerateParams, model, inputCounts[index]!));
    if (changes.some((change) => change.issues.some((issue) => issue.field === 'inputs'))) {
      toast.push('部分节点的参考图与该模型不兼容，请调整后再切换', 'warn');
      return;
    }
    void save(ids.map((nodeId, index) => ({ nodeId, modelId, params: changes[index]!.changes })));
  };
  const mixed = <option value="mixed" disabled>各自保留</option>;
  const value = (key: string, fallback?: number) => commonValue(nodes.map((node) => String(node.params[key] ?? fallback ?? '')));

  return (
    <div className="scroll-thin flex h-full flex-col gap-3 overflow-y-auto p-4">
      {type === 'generate' ? (
        <>
          <p className="text-xs text-muted">修改会立即应用到选中的 {nodes.length} 个生图节点，各自的提示词和参考图会保留。</p>
          <fieldset disabled={!editable || saving} className="grid grid-cols-2 gap-3">
            <Field label="图像模型" className="col-span-2">
              <Select aria-label="批量设置模型" value={commonValue(nodes.map((node) => node.modelId))} onChange={(e) => changeModel(e.target.value)}>
                {mixed}<option value="" disabled>选择模型</option>
                {models.map((model) => <option key={model.id} value={model.id}>{model.alias} · {model.channelName}</option>)}
              </Select>
            </Field>
            <Field label="尺寸 / 比例">
              <Select aria-label="批量设置尺寸" value={value('size')} onChange={(e) => changeParams({ size: e.target.value || null })}>
                {mixed}<option value="">模型默认</option>
                {sizes.map((size) => <option key={size.id} value={size.id}>{size.label}</option>)}
              </Select>
            </Field>
            <Field label="每个节点的张数">
              <Select aria-label="批量设置张数" value={value('count', 1)} onChange={(e) => changeParams({ count: Number(e.target.value) })}>
                {mixed}{Array.from({ length: maxOutputs }, (_, index) => <option key={index} value={index + 1}>{index + 1} 张</option>)}
              </Select>
            </Field>
            {maxReferences > 0 && <Field label="参考图上限">
              <Select aria-label="批量设置参考图上限" value={commonValue(nodes.map((node, i) => getReferenceImageLimit(node.params, selectedModels[i]?.capabilities)))}
                onChange={(e) => changeParams({ referenceLimit: Number(e.target.value) })}>
                {mixed}{Array.from({ length: maxReferences }, (_, index) => (
                  <option key={index} value={index + 1} disabled={index + 1 < Math.max(...inputCounts)}>{index + 1} 张</option>
                ))}
              </Select>
            </Field>}
            {!!qualities.length && <Field label="质量">
              <Select aria-label="批量设置质量" value={value('quality')} onChange={(e) => changeParams({ quality: e.target.value || null })}>
                {mixed}<option value="">模型默认</option>
                {qualities.map((quality) => <option key={quality.id} value={quality.id}>{quality.label}</option>)}
              </Select>
            </Field>}
          </fieldset>
        </>
      ) : type ? (
        <fieldset disabled={!editable || saving} className="flex flex-col gap-3">
          <Field label="统一节点名称"><TextInput value={name} maxLength={120} onChange={(e) => setName(e.target.value)} placeholder="留空保留各自名称" /></Field>
          {type === 'note' && <Field label="统一便签内容">
            <TextArea value={text} rows={3} maxLength={4000} placeholder="留空保留各自内容" onChange={(e) => setText(e.target.value)} />
          </Field>}
          <Button variant="primary" disabled={!name.trim() && !text} onClick={() => void save(ids.map((nodeId) => ({
            nodeId, name: name.trim() || undefined, params: text ? { text } : undefined
          })))}>应用到 {ids.length} 个节点</Button>
        </fieldset>
      ) : <p className="text-xs text-muted">选中了多种类型。选择同一类型的节点即可统一编辑。</p>}
      <div className="mt-auto flex flex-wrap items-center gap-2 border-t border-line pt-3">
        <Button size="sm" variant="ghost" onClick={() => useCanvasStore.getState().setSelection([])}>清空选择</Button>
        <Button size="sm" variant="danger" disabled={!editable || saving} onClick={() => actions.deleteNodes(ids)}><Trash2 size={13} /> 批量删除</Button>
        {type === 'generate' && <Button variant="primary" className="ml-auto" disabled={!editable || saving || !runnable.length}
          onClick={() => runnable.forEach((node) => actions.runNode(node.id))}>
          <Play size={13} /> 批量运行 {runnable.length} 个节点
        </Button>}
      </div>
    </div>
  );
}
