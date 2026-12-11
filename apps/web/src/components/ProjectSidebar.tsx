import { useQuery } from '@tanstack/react-query';
import { Archive, ChevronLeft, ChevronRight, Search, Star } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import type { ProjectSummary } from '@aiw/contracts';
import { api } from '../lib/api';
import { useCanvasStore } from '../state/canvas';
import { flushAllDrafts } from '../state/canvas';
import type { DraftState } from '../state/types';
import { FlushFailureDialog } from './FlushFailure';
import { useSession } from '../state/session';
import { Button, TextInput } from './ui';
import { useToast } from './ui';

export interface ProjectSidebarProps {
  collapsed: boolean;
  onToggle: () => void;
  currentProjectId: string;
}

export function ProjectSidebar({ collapsed, onToggle, currentProjectId }: ProjectSidebarProps) {
  const [query, setQuery] = useState('');
  const [renaming, setRenaming] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [flushFailure, setFlushFailure] = useState<Record<string, DraftState & { updatedAt: number }> | null>(null);
  const navigate = useNavigate();
  const toast = useToast();
  const session = useSession();
  const currentTitle = useCanvasStore((s) => s.title);

  const projectsQuery = useQuery<ProjectSummary[]>({
    queryKey: ['projects', 'all'],
    queryFn: () => api.get<ProjectSummary[]>('/projects', { scope: 'all', limit: 100 })
  });

  const currentCover = projectsQuery.data?.find((p) => p.id === currentProjectId)?.coverThumbUrl ?? null;

  const projects = useMemo(() => {
    const list = projectsQuery.data ?? [];
    const keyword = query.trim().toLowerCase();
    if (!keyword) return list;
    return list.filter((p) => p.title.toLowerCase().includes(keyword));
  }, [projectsQuery.data, query]);

  if (collapsed) {
    return (
      <aside className="flex w-10 shrink-0 flex-col items-center border-r border-line bg-panel py-2">
        <button type="button" aria-label="展开项目栏" className="rounded p-1 text-muted hover:text-ink" onClick={onToggle}>
          <ChevronRight size={16} />
        </button>
      </aside>
    );
  }

  const openProject = async (id: string) => {
    if (id === currentProjectId) return;
    const flushed = await flushAllDrafts();
    if (!flushed) {
      setFlushFailure(useCanvasStore.getState().drafts);
      toast.push('有待保存的修改未能提交，已停留在当前项目。可复制草稿后再切换。', 'danger');
      return;
    }
    navigate(`/p/${id}`);
  };

  const patchProject = async (id: string, body: Record<string, unknown>) => {
    try {
      await api.patch(`/projects/${id}`, body);
      await projectsQuery.refetch();
    } catch (e) {
      toast.push(e instanceof Error ? e.message : '操作失败', 'danger');
    }
  };

  return (
    <aside className="flex w-56 shrink-0 flex-col border-r border-line bg-panel" style={{ width: 224 }}>
      <div className="flex items-center gap-1 border-b border-line px-2 py-2">
        <div className="relative flex-1">
          <Search size={13} className="absolute left-2 top-1/2 -translate-y-1/2 text-faint" />
          <TextInput
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索项目"
            className="pl-7"
          />
        </div>
        <button type="button" aria-label="收起项目栏" className="rounded p-1 text-muted hover:text-ink" onClick={onToggle}>
          <ChevronLeft size={16} />
        </button>
      </div>

      <div className="border-b border-line px-3 py-2">
        <p className="text-[11px] text-faint">当前项目</p>
        <p className="truncate text-[13px] text-ink">{currentTitle || '—'}</p>
        {currentCover ? (
          <img src={currentCover} alt="项目封面" className="mt-2 h-20 w-full rounded border border-line object-cover" />
        ) : (
          <div className="mt-2 flex h-20 items-center justify-center rounded border border-line bg-canvas-2 text-[11px] text-faint">
            暂无封面
          </div>
        )}
      </div>

      <div className="scroll-thin flex-1 overflow-y-auto px-1 py-1">
        {projectsQuery.isPending ? <p className="px-2 py-2 text-[12px] text-faint">加载中…</p> : null}
        {!projectsQuery.isPending && !projects.length ? <p className="px-2 py-2 text-[12px] text-faint">没有匹配的项目</p> : null}
        {projects.map((project) => {
          const active = project.id === currentProjectId;
          const isOwner = session.user?.id === project.ownerId;
          return (
            <div
              key={project.id}
              className={`group mb-0.5 rounded-md px-2 py-1.5 ${active ? 'bg-panel-3' : 'hover:bg-panel-2'}`}
            >
              <div className="flex items-center gap-1">
                {renaming === project.id ? (
                  <input
                    autoFocus
                    value={renameValue}
                    onChange={(e) => setRenameValue(e.target.value)}
                    onBlur={() => {
                      setRenaming(null);
                      if (renameValue.trim() && renameValue !== project.title) {
                        void patchProject(project.id, { title: renameValue.trim() });
                      }
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') e.currentTarget.blur();
                      if (e.key === 'Escape') setRenaming(null);
                    }}
                    className="w-full rounded border border-accent-dim bg-canvas-2 px-1 py-0.5 text-[12px] outline-none"
                  />
                ) : (
                  <button
                    type="button"
                    className="flex-1 truncate text-left text-[12px] text-ink"
                    onClick={() => void openProject(project.id)}
                    title={project.title}
                  >
                    {project.title}
                  </button>
                )}
                <button
                  type="button"
                  aria-label="收藏"
                  className={`rounded p-0.5 ${project.favorite ? 'text-warn' : 'text-faint opacity-0 group-hover:opacity-100'}`}
                  onClick={() => void patchProject(project.id, { favorite: !project.favorite })}
                >
                  <Star size={12} />
                </button>
                {isOwner ? (
                  <button
                    type="button"
                    aria-label="归档"
                    className={`rounded p-0.5 text-faint opacity-0 group-hover:opacity-100 ${project.archivedAt ? 'text-accent' : ''}`}
                    onClick={() => void patchProject(project.id, { archived: !project.archivedAt })}
                  >
                    <Archive size={12} />
                  </button>
                ) : null}
              </div>
              {isOwner ? (
                <button
                  type="button"
                  className="mt-0.5 text-[11px] text-faint opacity-0 transition-opacity hover:text-accent group-hover:opacity-100"
                  onClick={() => {
                    setRenaming(project.id);
                    setRenameValue(project.title);
                  }}
                >
                  重命名
                </button>
              ) : null}
            </div>
          );
        })}
      </div>

      <div className="border-t border-line px-2 py-2">
        <Button size="sm" variant="ghost" className="w-full" onClick={() => navigate('/projects')}>
          全部项目
        </Button>
      </div>

      {flushFailure ? <FlushFailureDialog drafts={flushFailure} onClose={() => setFlushFailure(null)} /> : null}
    </aside>
  );
}
