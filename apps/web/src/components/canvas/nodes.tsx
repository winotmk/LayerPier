import { Handle, Position, useUpdateNodeInternals, type NodeProps } from '@xyflow/react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import {
  ChevronDown, Copy, Download, History, ImageIcon, ImagePlus, Loader2, Maximize2, MoreHorizontal, Play, Sparkles, SquarePen, StickyNote, Trash2, Upload
} from 'lucide-react';
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { ACTIVE_JOB_STATUSES, type EdgeDTO, type GenerateParams, type NodeStatus, type NodeType } from '@aiw/contracts';
import { getReferenceImageLimit } from '@aiw/domain';
import { useCanvasStore } from '../../state/canvas';
import { statusMeta } from './statusMeta';
import { useWorkbench } from './context';
import { useLocalDraft } from '../../hooks/useLocalDraft';
import { Lightbox } from '../Lightbox';
import { Badge } from '../ui';

function NodeMenu({ id, type, hasVersion, busy }: { id: string; type: NodeType; hasVersion: boolean; busy?: boolean }) {
  const workbench = useWorkbench();
  const item = 'flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-[12px] outline-none data-[highlighted]:bg-panel-3 data-[disabled]:opacity-50';
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <button type="button" aria-label="节点操作" className="nodrag rounded p-1 text-muted hover:bg-panel-3 hover:text-ink">
          <MoreHorizontal size={15} />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content align="end" sideOffset={4} className="z-50 min-w-36 rounded-lg border border-line-2 bg-panel-2 p-1 shadow-xl">
          {workbench.canEdit ? (
            <>
              {type === 'generate' ? (
                <DropdownMenu.Item className={item} disabled={busy} onSelect={() => workbench.runNode(id)}><Play size={13} /> 运行生图</DropdownMenu.Item>
              ) : null}
              {type === 'asset' ? (
                <DropdownMenu.Item className={item} onSelect={() => workbench.uploadAsset(id)}><Upload size={13} /> {hasVersion ? '更新图片' : '上传图片'}</DropdownMenu.Item>
              ) : null}
              <DropdownMenu.Item className={item} onSelect={() => workbench.duplicateNode(id)}><Copy size={13} /> 复制节点</DropdownMenu.Item>
              <DropdownMenu.Item className={item} onSelect={() => workbench.deleteNode(id)}><Trash2 size={13} /> 删除节点</DropdownMenu.Item>
            </>
          ) : null}
          {type !== 'note' ? (
            <DropdownMenu.Item className={item} onSelect={() => workbench.openHistory(id)}><History size={13} /> 查看历史</DropdownMenu.Item>
          ) : null}
          {type === 'generate' ? (
            <DropdownMenu.Item className={item} onSelect={() => workbench.openJobs(id)}><History size={13} /> 查看任务</DropdownMenu.Item>
          ) : null}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

function NodeHeader({ id, type, name, status, hasVersion, busy }: {
  id: string; type: NodeType; name: string; status?: NodeStatus; hasVersion: boolean; busy?: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(name);
  const workbench = useWorkbench();
  const Icon = type === 'asset' ? ImageIcon : type === 'generate' ? Sparkles : StickyNote;
  const meta = statusMeta(status);
  return (
    <div className="flex h-10 items-center gap-1.5 px-2.5">
      <span className="grid size-6 shrink-0 place-items-center rounded-md bg-accent/10 text-accent"><Icon size={13} /></span>
      {editing ? (
        <input
          autoFocus
          value={value}
          aria-label="节点名称"
          maxLength={120}
          className="nodrag min-w-0 flex-1 rounded border border-accent-dim bg-canvas-2 px-1.5 text-[12px] outline-none"
          onChange={(event) => setValue(event.target.value)}
          onBlur={() => {
            setEditing(false);
            if (value.trim() && value.trim() !== name) workbench.renameNode(id, value.trim());
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) event.currentTarget.blur();
            if (event.key === 'Escape') setEditing(false);
          }}
        />
      ) : (
        <>
          <span className="min-w-0 flex-1 truncate text-[12px] font-semibold text-ink" title={name}>{name}</span>
          {workbench.canEdit ? (
            <button type="button" aria-label="重命名节点" className="nodrag rounded p-1 text-faint hover:text-ink" onClick={() => {
              setValue(name);
              setEditing(true);
            }}><SquarePen size={12} /></button>
          ) : null}
        </>
      )}
      {type === 'generate' && status && status.kind !== 'ok' && status.kind !== 'needsGenerate' && !busy ? (
        <Badge tone={meta.tone} className="max-w-20"><span className="truncate" title={status.reasons[0]?.message}>{meta.label}</span></Badge>
      ) : null}
      {type === 'note' && !workbench.canEdit ? null : <NodeMenu id={id} type={type} hasVersion={hasVersion} busy={busy} />}
    </div>
  );
}

function ReferenceHandles({ nodeId, inputs, open }: { nodeId: string; inputs: EdgeDTO[]; open: boolean }) {
  const updateNodeInternals = useUpdateNodeInternals();
  const handles = inputs.map((edge) => `in-${edge.id}`);
  if (open) handles.push('in-next');
  const handleIds = handles.join(',');
  useEffect(() => updateNodeInternals(nodeId), [nodeId, handleIds, updateNodeInternals]);

  const gap = handles.length > 1 ? Math.min(24, 124 / (handles.length - 1)) : 0;
  return handles.map((handle, index) => {
    const empty = handle === 'in-next';
    const offset = (index - (handles.length - 1) / 2) * gap;
    const label = empty ? `连接参考图 ${index + 1}` : `参考图 ${index + 1}`;
    return (
      <Handle
        key={handle}
        id={handle}
        type="target"
        position={Position.Left}
        isConnectableStart={false}
        isConnectableEnd={empty}
        title={label}
        aria-label={label}
        className={empty ? 'image-node-handle image-node-handle-empty' : 'image-node-handle'}
        style={{ top: `calc(50% + ${offset}px)` }}
      />
    );
  });
}

function ImageNodeCard({ id, selected, type }: Pick<NodeProps, 'id' | 'selected'> & { type: 'asset' | 'generate' }) {
  const workbench = useWorkbench();
  const node = useCanvasStore((state) => state.display.nodes.find((item) => item.id === id));
  const version = useCanvasStore((state) => state.display.versions.find((item) => item.id === node?.currentVersionId));
  const status = useCanvasStore((state) => state.statuses[id]);
  const highlighted = useCanvasStore((state) => state.highlight.includes(id));
  const collaborator = useCanvasStore((state) => state.presence.find((user) =>
    user.userId !== state.me?.id && user.selection?.includes(id)));
  const jobs = useCanvasStore((state) => state.jobs);
  const edges = useCanvasStore((state) => state.display.edges);
  const inputs = useMemo(() => type === 'generate'
    ? edges.filter((edge) => edge.targetId === id && !edge.deletedAt).sort((a, b) => a.position - b.position) : [], [edges, id, type]);
  const capabilities = useCanvasStore((state) => node?.modelId ? state.models.get(node.modelId)?.capabilities : undefined);
  const [preview, setPreview] = useState(false);

  if (!node) return null;
  const referenceLimit = getReferenceImageLimit(node.params as GenerateParams, capabilities);
  const job = type === 'generate' ? jobs.find((item) => item.nodeId === id) : undefined;
  const active = job && ACTIVE_JOB_STATUSES.includes(job.status);
  const busy = active || workbench.submittingNodes.has(id);
  const jobLabel = workbench.submittingNodes.has(id) ? '正在提交'
    : job?.status === 'unknown' ? '结果待核对'
    : job?.status === 'queued' ? '排队中'
    : active ? '生成中'
    : job?.status === 'failed' ? '生成失败'
    : job?.status === 'partial' ? '部分完成' : null;
  const Icon = type === 'asset' ? ImagePlus : Sparkles;
  const border = selected ? 'border-accent shadow-accent/15' : highlighted ? 'border-accent-dim' : 'border-line-2';

  return (
    <div data-node-id={id} className={'w-64 rounded-xl border bg-panel shadow-xl transition-colors ' + border}>
      <NodeHeader id={id} name={node.name} type={type} status={status} hasVersion={Boolean(version)} busy={busy} />
      {collaborator && <span className="pointer-events-none absolute -top-6 left-1 max-w-44 truncate rounded-md border border-accent-dim bg-panel px-2 py-0.5 text-[11px] text-accent">{collaborator.displayName} 已选中</span>}
      <div className="relative mx-2.5 h-36 overflow-hidden rounded-lg border border-line bg-canvas-2">
        {version ? (
          <img src={version.thumbUrl} alt={node.name + '缩略图'} onDoubleClick={() => setPreview(true)} draggable={false} decoding="async" className="size-full object-contain" />
        ) : type === 'asset' && workbench.canEdit ? (
          <button type="button" className="nodrag grid size-full place-content-center justify-items-center gap-2 text-[12px] text-muted hover:bg-panel-2 hover:text-accent" onClick={() => workbench.uploadAsset(id)}>
            <Icon size={22} strokeWidth={1.5} /> 上传图片
          </button>
        ) : (
          <div className="grid size-full place-content-center justify-items-center gap-2 text-[12px] text-muted">
            <Icon size={22} strokeWidth={1.5} className="text-accent/65" />
            {type === 'asset' ? '等待图片' : jobLabel ? null : '等待生成'}
          </div>
        )}
        {jobLabel ? (
          <button
            type="button"
            className={'nodrag absolute bottom-2 left-2 inline-flex max-w-[90%] items-center gap-1.5 rounded-md border border-line-2 bg-panel/95 px-2 py-1 text-[11px] shadow-md ' + (busy ? 'text-accent' : 'text-warn')}
            title={job?.errorMessage ?? '查看任务详情'}
            onClick={() => workbench.openJobs(id)}
            aria-live="polite"
          >
            {busy && job?.status !== 'unknown' ? <Loader2 size={12} className="animate-spin" /> : null}{jobLabel}
          </button>
        ) : null}
      </div>
      <div className="flex h-8 items-center gap-2 px-2.5 text-[11px] text-muted">
        {type === 'generate' ? <span>{inputs.length ? inputs.length + ' 张参考图' : '文生图'}</span> : null}
        {version ? (
          <>
            <button type="button" className="nodrag flex items-center gap-1 rounded border border-line-2 bg-panel-2 px-1.5 py-0.5 text-ink hover:border-accent-dim"
              aria-label={'查看版本，当前 v' + version.number} title="切换或删除版本" onClick={() => workbench.openHistory(id)}>
              <img src={version.thumbUrl} alt="" className="size-4 rounded-sm object-cover" /> v{version.number} <ChevronDown size={11} />
            </button>
            <span className="text-faint">{version.width}×{version.height}</span>
            <button type="button" aria-label="查看大图" className="nodrag ml-auto rounded p-1 hover:bg-panel-3 hover:text-ink" onClick={() => setPreview(true)}><Maximize2 size={12} /></button>
          </>
        ) : node.nextVersion > 1 ? (
          <button type="button" className="nodrag ml-auto flex items-center gap-1 hover:text-accent" onClick={() => workbench.openHistory(id)}><History size={12} /> 历史版本</button>
        ) : type === 'asset' && workbench.canEdit ? <span>也可直接粘贴</span> : null}
      </div>
      {type === 'generate' ? <ReferenceHandles nodeId={id} inputs={inputs} open={workbench.canEdit && inputs.length < referenceLimit} /> : null}
      <Handle type="source" position={Position.Right} id="out" className="image-node-handle" />
      {preview && version ? (
        <Lightbox open onOpenChange={setPreview} url={version.previewUrl} title={node.name + ' · v' + version.number}
          footer={<a href={version.originalUrl} download={node.name} className="inline-flex items-center gap-1.5 rounded-md border border-line bg-panel-2 px-2.5 py-1.5 text-[12px] text-ink hover:bg-panel-3"><Download size={13} /> 下载原图</a>}
        />
      ) : null}
    </div>
  );
}

export const AssetNode = memo(function AssetNode({ id, selected }: NodeProps) {
  return <ImageNodeCard id={id} type="asset" selected={selected} />;
});

export const GenerateNode = memo(function GenerateNode({ id, selected }: NodeProps) {
  return <ImageNodeCard id={id} type="generate" selected={selected} />;
});

export const NoteNode = memo(function NoteNode({ id, selected }: NodeProps) {
  const workbench = useWorkbench();
  const node = useCanvasStore((state) => state.display.nodes.find((item) => item.id === id));
  const text = (node?.params as { text?: string } | undefined)?.text ?? '';
  const timer = useRef<number | null>(null);

  const flush = () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
    void useCanvasStore.getState().flushNode(id);
  };
  useEffect(() => () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
  }, []);
  useLocalDraft(id, text, (value) => {
    if (workbench.canEdit) useCanvasStore.getState().setDraft(id, { params: { text: value } });
  });

  return (
    <div data-node-id={id} className={'w-64 rounded-xl border bg-panel shadow-xl ' + (selected ? 'border-accent' : 'border-line-2')}>
      <NodeHeader id={id} name={node?.name ?? '便签'} type="note" hasVersion={false} />
      <div className="px-2.5 pb-2.5">
        <textarea
          value={text}
          aria-label="便签内容"
          placeholder="写点说明…"
          readOnly={!workbench.canEdit}
          className="nodrag nowheel h-28 w-full resize-none rounded-lg border border-line bg-canvas-2 p-2 text-[12px] leading-5 outline-none focus:border-accent-dim"
          onChange={(event) => {
            useCanvasStore.getState().setDraft(id, { params: { text: event.target.value } });
            if (timer.current !== null) window.clearTimeout(timer.current);
            timer.current = window.setTimeout(flush, 600);
          }}
          onBlur={flush}
        />
      </div>
    </div>
  );
});
