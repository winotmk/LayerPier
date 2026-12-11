import {
  AlertTriangle,
  CheckCircle2,
  CloudOff,
  ImagePlus,
  Maximize2,
  Loader2,
  LogOut,
  NotebookPen,
  Redo2,
  Shapes,
  StickyNote,
  Undo2,
  Users,
  XCircle
} from 'lucide-react';
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import type { NodeType } from '@aiw/contracts';
import { useCanvasStore } from '../state/canvas';
import { useSession } from '../state/session';
import { api } from '../lib/api';
import { Button } from './ui';

export interface TopBarProps {
  onAddNode: (type: NodeType) => void;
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

export function TopBar({ onAddNode, onFitAll, onOpenJobs, onOpenMembers, onRename, activeJobCount }: TopBarProps) {
  const title = useCanvasStore((s) => s.title);
  const role = useCanvasStore((s) => s.role);
  const canUndo = useCanvasStore((s) => s.undoStack.length > 0);
  const canRedo = useCanvasStore((s) => s.redoStack.length > 0);
  const store = useCanvasStore;
  const session = useSession();
  const navigate = useNavigate();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(title);

  return (
    <header className="flex h-12 shrink-0 items-center gap-3 border-b border-line bg-panel px-3">
      <div className="flex min-w-0 items-center gap-2">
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
            className="truncate text-[14px] font-semibold text-ink"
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
        <SaveIndicator />
      </div>

      <div className="flex items-center gap-1">
        <Button
          size="sm"
          variant="ghost"
          disabled={!canUndo}
          onClick={() => void useCanvasStore.getState().undo()}
          title="撤销自己的最近一次可逆操作"
        >
          <Undo2 size={13} /> 撤销
        </Button>
        <Button size="sm" variant="ghost" disabled={!canRedo} onClick={() => void useCanvasStore.getState().redo()}>
          <Redo2 size={13} /> 重做
        </Button>
        <Button size="sm" variant="ghost" onClick={onFitAll} title="适配全部（快捷键 F）">
          <Maximize2 size={13} /> 适配全部
        </Button>
        <div className="flex items-center overflow-hidden rounded-md border border-line">
          <Button size="sm" variant="ghost" className="rounded-r-none" onClick={() => onAddNode('generate')} title="新建生图节点">
            <Shapes size={13} /> 添加节点
          </Button>
          <button
            type="button"
            className="border-l border-line px-1.5 py-1 text-muted hover:bg-panel-2 hover:text-ink"
            title="选择节点类型"
            onClick={() => onAddNode('note')}
          >
            <StickyNote size={13} />
          </button>
        </div>
      </div>

      <div className="ml-auto flex items-center gap-3">
        <PresenceAvatars />
        <Button size="sm" variant="ghost" onClick={onOpenJobs}>
          <ImagePlus size={13} /> 任务 {activeJobCount > 0 ? `(${activeJobCount})` : ''}
        </Button>
        <Button size="sm" variant="ghost" onClick={onOpenMembers}>
          <Users size={13} /> 成员
        </Button>
        <span className="text-[12px] text-muted">{session.user?.displayName}</span>
        <Button
          size="sm"
          variant="ghost"
          title="退出登录"
          onClick={async () => {
            try {
              await api.post('/auth/logout');
            } catch {
              /* 退出失败也返回登录页 */
            }
            navigate('/login');
          }}
        >
          <LogOut size={13} /> 退出
        </Button>
      </div>
    </header>
  );
}
