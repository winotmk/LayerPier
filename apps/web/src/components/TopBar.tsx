import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import {
  AlertTriangle,
  CheckCircle2,
  Check,
  CloudOff,
  ChevronDown,
  Layers3,
  ImagePlus,
  Maximize2,
  Loader2,
  LogOut,
  Plus,
  Redo2,
  Waypoints,
  Undo2,
  Users,
  XCircle
} from 'lucide-react';
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useCanvasStore } from '../state/canvas';
import { useSession } from '../state/session';
import { requestUpload } from '../lib/uploadBus';
import type { EdgeStyle } from './canvas/edges';
import { ModelSettings } from './ModelSettings';
import { Button, useToast } from './ui';

export interface TopBarProps {
  onAddNode: () => void;
  canAddNode: boolean;
  edgeStyle: EdgeStyle;
  onEdgeStyleChange: (style: EdgeStyle) => void;
  onFitAll: () => void;
  onOpenJobs: () => void;
  onOpenMembers: () => void;
  onRename: (title: string) => void;
  activeJobCount: number;
}

function SaveIndicator() {
  const saveState = useCanvasStore((s) => s.saveState);
  const message = useCanvasStore((s) => s.saveMessage);

  if (saveState === 'saving') {
    return (
      <span className="inline-flex items-center gap-1 text-[12px] text-muted">
        <Loader2 size={12} className="animate-spin" /> 正在保存
      </span>
    );
  }
  if (saveState === 'offline') {
    return (
      <span title={message ?? '离线只读'} className="inline-flex items-center gap-1 text-[12px] text-warn">
        <CloudOff size={12} /> 离线只读
      </span>
    );
  }
  if (saveState === 'conflict') {
    return (
      <span title={message ?? '存在冲突'} className="inline-flex items-center gap-1 text-[12px] text-warn">
        <AlertTriangle size={12} /> 冲突待处理
      </span>
    );
  }
  if (saveState === 'error') {
    return (
      <span title={message ?? '保存失败'} className="inline-flex items-center gap-1 text-[12px] text-danger">
        <XCircle size={12} /> 保存失败
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 text-[12px] text-muted">
      <CheckCircle2 size={12} /> 已保存
    </span>
  );
}

function PresenceAvatars() {
  const presence = useCanvasStore((s) => s.presence);
  const myId = useCanvasStore((s) => s.me?.id ?? '');
  const users = presence.filter((p) => p.userId !== myId);
  const unique = users.filter((p, index) => users.findIndex((u) => u.userId === p.userId) === index);
  if (!unique.length) return null;
  return (
    <div className="flex items-center -space-x-1.5" title={unique.map((u) => u.displayName).join('、')}>
      {unique.slice(0, 5).map((user) => (
        <span
          key={user.tabId}
          className="flex h-6 w-6 items-center justify-center rounded-full border border-panel bg-panel-3 text-[10px] text-ink"
        >
          {user.displayName.slice(0, 1)}
        </span>
      ))}
      {unique.length > 5 ? <span className="text-[11px] text-faint">+{unique.length - 5}</span> : null}
    </div>
  );
}

export function TopBar({
  onAddNode, canAddNode, edgeStyle, onEdgeStyleChange, onFitAll, onOpenJobs, onOpenMembers, onRename, activeJobCount
}: TopBarProps) {
  const title = useCanvasStore((s) => s.title);
  const role = useCanvasStore((s) => s.role);
  const canUndo = useCanvasStore((s) => s.undoStack.length > 0);
  const canRedo = useCanvasStore((s) => s.redoStack.length > 0);
  const session = useSession();
  const toast = useToast();
  const navigate = useNavigate();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(title);

  return (
    <header className="flex h-13 shrink-0 items-center gap-2 border-b border-line bg-panel px-3 lg:gap-4">
      <div className="flex min-w-0 items-center gap-2 lg:gap-3">
        <span className="grid size-7 shrink-0 place-items-center rounded-lg border border-accent/25 bg-accent/10 text-accent" aria-label="LayerPier">
          <Layers3 size={15} />
        </span>
        {editing ? (
          <input
            autoFocus
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onBlur={() => {
              setEditing(false);
              if (value.trim() && value !== title) onRename(value.trim());
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.currentTarget.blur();
              if (e.key === 'Escape') {
                setValue(title);
                setEditing(false);
              }
            }}
            className="w-56 rounded border border-accent-dim bg-canvas-2 px-2 py-1 text-[13px] outline-none"
          />
        ) : (
          <button
            type="button"
            className="max-w-40 truncate text-[14px] font-semibold text-ink xl:max-w-64"
            title={role === 'owner' ? '点击重命名项目' : title}
            onClick={() => {
              if (role !== 'owner') return;
              setValue(title);
              setEditing(true);
            }}
          >
            {title || '未命名项目'}
          </button>
        )}
        <span className="hidden shrink-0 lg:inline-flex"><SaveIndicator /></span>
      </div>

      <div className="flex shrink-0 items-center gap-0.5 border-l border-line pl-2 lg:gap-1 lg:pl-4">
        <Button size="sm" className="mr-1" onClick={onAddNode} disabled={!canAddNode} aria-haspopup="dialog">
          <Plus size={14} className="text-accent" /> 添加节点 <ChevronDown size={12} className="hidden text-faint sm:block" />
        </Button>
        <Button size="sm" variant="ghost" disabled={!canAddNode} onClick={() => requestUpload(null)} aria-label="上传图片" title="上传图片">
          <ImagePlus size={15} />
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={!canUndo}
          onClick={() => void useCanvasStore.getState().undo()}
          title="撤销自己的最近一次可逆操作"
        >
          <Undo2 size={13} /> <span className="hidden xl:inline">撤销</span>
        </Button>
        <Button size="sm" variant="ghost" disabled={!canRedo} onClick={() => void useCanvasStore.getState().redo()} aria-label="重做">
          <Redo2 size={13} /> <span className="hidden xl:inline">重做</span>
        </Button>
        <Button size="sm" variant="ghost" onClick={onFitAll} title="适配全部（快捷键 F）">
          <Maximize2 size={13} /> <span className="hidden xl:inline">适配全部</span>
        </Button>
        <DropdownMenu.Root>
          <DropdownMenu.Trigger asChild>
            <Button size="sm" variant="ghost" aria-label="画布设置" title="画布设置"><Waypoints size={15} /></Button>
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal>
            <DropdownMenu.Content align="start" sideOffset={7} className="z-50 min-w-36 rounded-lg border border-line-2 bg-panel-2 p-1 shadow-xl">
              <DropdownMenu.Label className="px-2.5 py-1.5 text-[11px] text-muted">连线样式</DropdownMenu.Label>
              <DropdownMenu.RadioGroup value={edgeStyle} onValueChange={(value) => onEdgeStyleChange(value === 'curve' ? 'curve' : 'step')}>
                {([{ value: 'step', label: '直角折线' }, { value: 'curve', label: '曲线' }] as const).map(({ value, label }) => (
                  <DropdownMenu.RadioItem key={value} value={value} className="flex cursor-pointer items-center justify-between gap-3 rounded px-2.5 py-1.5 text-[12px] outline-none data-[highlighted]:bg-panel-3">
                    {label}<DropdownMenu.ItemIndicator><Check size={13} className="text-accent" /></DropdownMenu.ItemIndicator>
                  </DropdownMenu.RadioItem>
                ))}
              </DropdownMenu.RadioGroup>
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>
      </div>

      <div className="ml-auto flex shrink-0 items-center gap-1 lg:gap-2">
        <PresenceAvatars />
        <ModelSettings compact />
        <Button size="sm" variant="ghost" onClick={onOpenJobs}>
          <ImagePlus size={13} /> 任务 {activeJobCount > 0 ? <span className="rounded bg-accent/10 px-1 text-accent">{activeJobCount}</span> : null}
        </Button>
        <Button size="sm" variant="ghost" onClick={onOpenMembers} aria-label="成员">
          <Users size={13} /> <span className="hidden lg:inline">成员</span>
        </Button>
        <span className="hidden max-w-24 truncate text-[12px] text-muted xl:inline">{session.user?.displayName}</span>
        <Button
          size="sm"
          variant="ghost"
          title="退出登录"
          onClick={async () => {
            try {
              await session.signOut();
              navigate('/login', { replace: true });
            } catch (error) {
              toast.push(error instanceof Error ? error.message : '退出登录失败', 'danger');
            }
          }}
        >
          <LogOut size={13} /> <span className="hidden lg:inline">退出</span>
        </Button>
      </div>
    </header>
  );
}
