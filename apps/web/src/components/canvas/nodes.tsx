import { Handle, Position, useViewport, type NodeProps } from '@xyflow/react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import {
  Copy,
  History,
  MoreHorizontal,
  Pencil,
  Play,
  SquarePen,
  Trash2,
  Upload,
  Users
} from 'lucide-react';
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import type { NodeStatus } from '@aiw/contracts';
import { useCanvasStore } from '../../state/canvas';
import { statusMeta, TONE_BORDER, TONE_TEXT } from './statusMeta';
import { useWorkbench } from './context';
import { useLocalDraft } from '../../hooks/useLocalDraft';

const NODE_WIDTH = 240;

interface NodeInfo {
  name: string;
  status: NodeStatus | undefined;
  lease: { displayName: string; leaseId: string; expiresAt: string } | undefined;
  version: { id: string; number: number; creatorName: string | null; thumbUrl: string; width: number; height: number } | undefined;
  inputs: Array<{ edgeId: string; sourceName: string; mode: string }>;
}

/** 节点按 ID 订阅状态与锁信息；派生数据用 useMemo 计算，避免无谓重渲染。 */
function useNodeInfo(id: string): NodeInfo {
  const displayNodes = useCanvasStore((s) => s.display.nodes);
  const displayEdges = useCanvasStore((s) => s.display.edges);
  const displayVersions = useCanvasStore((s) => s.display.versions);
  const status = useCanvasStore((s) => s.statuses[id]);
  const lease = useCanvasStore((s) => s.leases[id]);

  return useMemo(() => {
    const node = displayNodes.find((n) => n.id === id);
    const version = node?.currentVersionId ? displayVersions.find((v) => v.id === node.currentVersionId) : undefined;
    const inputs = displayEdges
      .filter((e) => e.targetId === id && !e.deletedAt)
      .sort((a, b) => a.position - b.position)
      .map((e) => {
        const source = displayNodes.find((n) => n.id === e.sourceId);
        return {
          edgeId: e.id,
          sourceName: source?.name ?? '来源',
          mode: e.mode,
          pinnedVersionId: e.pinnedVersionId
        };
      });
    return {
      name: node?.name ?? '',
      status,
      lease: lease ? { displayName: lease.displayName, leaseId: lease.leaseId, expiresAt: lease.expiresAt } : undefined,
      version: version
        ? {
            id: version.id,
            number: version.number,
            creatorName: version.creatorName,
            thumbUrl: version.thumbUrl,
            width: version.width,
            height: version.height
          }
        : undefined,
      inputs
    };
  }, [id, displayNodes, displayEdges, displayVersions, status, lease]);
}

function LockBadge({ displayName, expiresAt }: { displayName: string; expiresAt: string }) {
  const [remain, setRemain] = useState(() => Math.max(0, Math.round((new Date(expiresAt).getTime() - Date.now()) / 1000)));
  useEffect(() => {
    const timer = window.setInterval(() => {
      setRemain(Math.max(0, Math.round((new Date(expiresAt).getTime() - Date.now()) / 1000)));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [expiresAt]);
  return (
    <span className="inline-flex items-center gap-1 rounded border border-warn/50 bg-warn/10 px-1.5 py-0.5 text-[11px] text-warn">
      <Users size={11} />
      {displayName} 正在编辑（{remain}s 后释放）
    </span>
  );
}

function StatusBadge({ status }: { status: NodeStatus | undefined }) {
  const meta = statusMeta(status);
  const Icon = meta.icon;
  return (
    <span
      title={status?.reasons?.length ? status.reasons.map((r) => r.message).join('；') : meta.hint}
      className={`inline-flex max-w-[130px] items-center gap-1 rounded border px-1.5 py-0.5 text-[11px] leading-4 ${TONE_BORDER[meta.tone]} ${TONE_TEXT[meta.tone]}`}
    >
      <Icon size={11} className="shrink-0" />
      <span className="truncate">{meta.label}</span>
    </span>
  );
}

function NodeMenu({ id, canEdit, hasVersion }: { id: string; canEdit: boolean; hasVersion: boolean }) {
  const workbench = useWorkbench();
  const item = 'flex w-full cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-[12px] text-ink outline-none data-[highlighted]:bg-panel-3';
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <button
          type="button"
          aria-label="节点操作"
          className="rounded p-1 text-faint transition-colors hover:bg-panel-3 hover:text-ink"
        >
          <MoreHorizontal size={14} />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content align="end" sideOffset={4} className="z-50 min-w-[160px] rounded-md border border-line bg-panel-2 p-1 shadow-xl">
          {canEdit ? (
            <>
              <DropdownMenu.Item className={item} onSelect={() => workbench.runNode(id)}>
                <Play size={12} /> 运行该节点
              </DropdownMenu.Item>
              <DropdownMenu.Item className={item} onSelect={() => workbench.duplicateNode(id)}>
                <Copy size={12} /> 复制节点
              </DropdownMenu.Item>
              {hasVersion ? null : (
                <DropdownMenu.Item className={item} onSelect={() => workbench.uploadAsset(id)}>
                  <Upload size={12} /> 上传图片
                </DropdownMenu.Item>
              )}
              <DropdownMenu.Item className={item} onSelect={() => workbench.deleteNode(id)}>
                <Trash2 size={12} /> 删除节点
              </DropdownMenu.Item>
              <DropdownMenu.Separator className="my-1 h-px bg-line" />
            </>
          ) : null}
          <DropdownMenu.Item className={item} onSelect={() => workbench.openHistory(id)}>
            <History size={12} /> 查看历史
          </DropdownMenu.Item>
          <DropdownMenu.Item className={item} onSelect={() => workbench.openJobs(id)}>
            <History size={12} /> 查看任务
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

function NodeHeader({
  id,
  name,
  status,
  canEdit,
  hasVersion
}: {
  id: string;
  name: string;
  status: NodeStatus | undefined;
  canEdit: boolean;
  hasVersion: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(name);
  const workbench = useWorkbench();

  useEffect(() => {
    setValue(name);
  }, [name]);

  if (editing) {
    return (
      <div className="flex items-center gap-1 border-b border-line px-2 py-1.5">
        <input
          autoFocus
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onBlur={() => {
            setEditing(false);
            if (value.trim() && value !== name) workbench.renameNode(id, value.trim());
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur();
            if (e.key === 'Escape') {
              setValue(name);
              setEditing(false);
            }
          }}
          className="w-full rounded border border-accent-dim bg-canvas-2 px-1 py-0.5 text-[12px] outline-none"
        />
      </div>
    );
  }

  return (
    <div className="flex items-center gap-1 border-b border-line px-2 py-1.5">
      <span className="truncate text-[12px] font-medium text-ink" title={name}>
        {name}
      </span>
      {canEdit ? (
        <button
          type="button"
          aria-label="重命名节点"
          className="rounded p-0.5 text-faint hover:text-ink"
          onClick={() => setEditing(true)}
        >
          <SquarePen size={12} />
        </button>
      ) : null}
      <span className="ml-auto flex items-center gap-1">
        <StatusBadge status={status} />
        <NodeMenu id={id} canEdit={canEdit} hasVersion={hasVersion} />
      </span>
    </div>
  );
}

function Thumbnail({ version, ratio }: { version: { thumbUrl: string } | undefined; ratio: number }) {
  if (!version) {
    return <div className="flex h-full w-full items-center justify-center bg-canvas-2 text-[11px] text-faint">暂无图片</div>;
  }
  return (
    <div className="flex h-full w-full items-center justify-center bg-canvas-2 p-1">
      <img
        src={version.thumbUrl}
        alt="节点缩略图"
        loading="lazy"
        decoding="async"
        style={{ aspectRatio: ratio > 0 ? String(ratio) : '1 / 1' }}
        className="max-h-full max-w-full rounded object-contain"
      />
    </div>
  );
}

function InputColumn({ inputs }: { inputs: Array<{ edgeId: string; sourceName: string; mode: string }> }) {
  if (!inputs.length) return null;
  return (
    <div className="flex w-[52px] shrink-0 flex-col gap-1 border-r border-line px-1 py-1.5">
      {inputs.map((input, index) => (
        <div
          key={input.edgeId}
          title={`${input.sourceName}（${input.mode === 'pinned' ? '固定版本' : '跟随当前'}）`}
          className="truncate rounded bg-panel-2 px-1 py-0.5 text-[10px] text-muted"
        >
          {index + 1}. {input.sourceName}
        </div>
      ))}
    </div>
  );
}

function NodeFooter({ version }: { version: { number: number; creatorName: string | null } | undefined }) {
  return (
    <div className="flex items-center gap-2 border-t border-line px-2 py-1 text-[11px] text-faint">
      <span className="rounded bg-panel-2 px-1 py-0.5 text-muted">{version ? `v${version.number}` : '无版本'}</span>
      <span className="truncate">{version?.creatorName ? `运行者 ${version.creatorName}` : '暂无运行记录'}</span>
    </div>
  );
}

export const AssetNode = memo(function AssetNode({ id, selected }: NodeProps) {
  const info = useNodeInfo(id);
  const highlighted = useCanvasStore((s) => s.highlight.includes(id));
  const { zoom } = useViewport();
  const workbench = useWorkbench();
  const compact = zoom < 0.4;
  const ratio = info.version && info.version.height ? info.version.width / info.version.height : 1;

  if (compact) {
    return (
      <div data-node-id={id} className="overflow-hidden rounded-md border border-line bg-panel shadow-lg" style={{ width: NODE_WIDTH }}>
        <div className="flex items-center gap-1 px-1.5 py-1 text-[11px] text-ink">
          <Pencil size={10} />
          <span className="truncate">{info.name}</span>
        </div>
        <Thumbnail version={info.version} ratio={ratio} />
        <Handle type="source" position={Position.Right} id="out" className="!h-2 !w-2 !border-panel !bg-accent" />
      </div>
    );
  }

  return (
    <div
      data-node-id={id}
      className={`overflow-hidden rounded-lg border bg-panel shadow-xl transition-shadow ${selected ? 'border-accent shadow-accent/20' : 'border-line'} ${highlighted && !selected ? 'ring-1 ring-accent/40' : ''}`}
      style={{ width: NODE_WIDTH }}
    >
      <NodeHeader id={id} name={info.name} status={info.status} canEdit={workbench.canEdit} hasVersion={Boolean(info.version)} />
      {info.lease && info.lease.displayName && !info.lease.leaseId ? (
        <div className="px-2 py-1">
          <LockBadge displayName={info.lease.displayName} expiresAt={info.lease.expiresAt} />
        </div>
      ) : null}
      <div className="flex h-[132px]">
        <InputColumn inputs={info.inputs} />
        <div className="flex-1">
          <Thumbnail version={info.version} ratio={ratio} />
        </div>
      </div>
      <NodeFooter version={info.version} />
      <Handle type="source" position={Position.Right} id="out" className="!h-2.5 !w-2.5 !border-panel !bg-accent" />
    </div>
  );
});

export const GenerateNode = memo(function GenerateNode({ id, selected }: NodeProps) {
  const info = useNodeInfo(id);
  const highlighted = useCanvasStore((s) => s.highlight.includes(id));
  const { zoom } = useViewport();
  const workbench = useWorkbench();
  const compact = zoom < 0.4;
  const ratio = info.version && info.version.height ? info.version.width / info.version.height : 1;

  if (compact) {
    return (
      <div data-node-id={id} className="overflow-hidden rounded-md border border-line bg-panel shadow-lg" style={{ width: NODE_WIDTH }}>
        <div className="flex items-center gap-1 px-1.5 py-1 text-[11px] text-ink">
          <Play size={10} />
          <span className="truncate">{info.name}</span>
        </div>
        <Thumbnail version={info.version} ratio={ratio} />
        <Handle type="target" position={Position.Left} id="in" className="!h-2 !w-2 !border-panel !bg-accent" />
        <Handle type="source" position={Position.Right} id="out" className="!h-2 !w-2 !border-panel !bg-accent" />
      </div>
    );
  }

  return (
    <div
      data-node-id={id}
      className={`overflow-hidden rounded-lg border bg-panel shadow-xl transition-shadow ${selected ? 'border-accent shadow-accent/20' : 'border-line'} ${highlighted && !selected ? 'ring-1 ring-accent/40' : ''}`}
      style={{ width: NODE_WIDTH }}
    >
      <NodeHeader id={id} name={info.name} status={info.status} canEdit={workbench.canEdit} hasVersion={Boolean(info.version)} />
      {info.lease && info.lease.displayName && !info.lease.leaseId ? (
        <div className="px-2 py-1">
          <LockBadge displayName={info.lease.displayName} expiresAt={info.lease.expiresAt} />
        </div>
      ) : null}
      <div className="flex h-[132px]">
        <InputColumn inputs={info.inputs} />
        <div className="flex-1">
          <Thumbnail version={info.version} ratio={ratio} />
        </div>
      </div>
      <NodeFooter version={info.version} />
      <Handle type="target" position={Position.Left} id="in" className="!h-2.5 !w-2.5 !border-panel !bg-accent" />
      <Handle type="source" position={Position.Right} id="out" className="!h-2.5 !w-2.5 !border-panel !bg-accent" />
    </div>
  );
});

export const NoteNode = memo(function NoteNode({ id, selected }: NodeProps) {
  const info = useNodeInfo(id);
  const highlighted = useCanvasStore((s) => s.highlight.includes(id));
  const workbench = useWorkbench();
  const draft = useCanvasStore((s) => s.drafts[id]);
  const nodeText = useCanvasStore((s) => {
    const params = s.display.nodes.find((n) => n.id === id)?.params as { text?: string } | undefined;
    return typeof params?.text === 'string' ? params.text : '';
  });
  const draftText = draft && typeof (draft.params as { text?: string }).text === 'string'
    ? String((draft.params as { text?: string }).text)
    : undefined;

  const displayText = draftText ?? nodeText;
  const noteTimer = useRef<number | null>(null);

  // 便签文字自动保存：停止输入 600ms 提交，失焦立即提交
  const scheduleNoteSave = () => {
    if (noteTimer.current) window.clearTimeout(noteTimer.current);
    noteTimer.current = window.setTimeout(() => {
      void useCanvasStore.getState().flushNode(id);
    }, 600);
  };

  useEffect(() => {
    return () => {
      if (noteTimer.current) window.clearTimeout(noteTimer.current);
    };
  }, []);

  useLocalDraft(id, displayText, (text) => {
    useCanvasStore.getState().setDraft(id, { params: { text } });
  });

  return (
    <div
      data-node-id={id}
      className={`overflow-hidden rounded-lg border bg-panel shadow-xl ${selected ? 'border-accent' : 'border-line'} ${highlighted && !selected ? 'ring-1 ring-accent/40' : ''}`}
      style={{ width: NODE_WIDTH }}
    >
      <NodeHeader id={id} name={info.name} status={info.status} canEdit={workbench.canEdit} hasVersion={false} />
      <div className="px-2 py-2">
        {workbench.canEdit ? (
          <textarea
            value={displayText}
            placeholder="写点说明…"
            onChange={(e) => {
              useCanvasStore.getState().setDraft(id, { params: { text: e.target.value } });
              scheduleNoteSave();
            }}
            onBlur={() => {
              if (noteTimer.current) window.clearTimeout(noteTimer.current);
              void useCanvasStore.getState().flushNode(id);
            }}
            className="h-[110px] w-full resize-none rounded border border-line bg-canvas-2 px-2 py-1 text-[12px] leading-5 outline-none focus:border-accent-dim"
          />
        ) : (
          <p className="h-[110px] overflow-auto whitespace-pre-wrap text-[12px] leading-5 text-muted">{displayText || '暂无内容'}</p>
        )}
      </div>
    </div>
  );
});
