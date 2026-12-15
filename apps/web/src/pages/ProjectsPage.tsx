import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Archive, LogOut, Plus, RotateCcw, Search, Star, Trash2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import type { ProjectSummary } from '@aiw/contracts';
import { api } from '../lib/api';
import { flushAllDrafts, useCanvasStore } from '../state/canvas';
import type { DraftState } from '../state/types';
import { ModelSettings } from '../components/ModelSettings';
import { FlushFailureDialog } from '../components/FlushFailure';
import { useSession } from '../state/session';
import { Badge, Button, EmptyState, Modal, Spinner, TextInput, useToast } from '../components/ui';

const SCOPES = [
  { key: 'recent', label: '最近打开' },
  { key: 'mine', label: '我创建的' },
  { key: 'shared', label: '与我共享' },
  { key: 'trash', label: '回收站' },
  { key: 'all', label: '全部' }
] as const;

type Scope = (typeof SCOPES)[number]['key'];

export function ProjectsPage() {
  const [scope, setScope] = useState<Scope>('recent');
  const [search, setSearch] = useState('');
  const [creating, setCreating] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [renaming, setRenaming] = useState<ProjectSummary | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [flushFailure, setFlushFailure] = useState<Record<string, DraftState & { updatedAt: number }> | null>(null);
  const navigate = useNavigate();
  const toast = useToast();
  const queryClient = useQueryClient();
  const session = useSession();

  const projectsQuery = useQuery<ProjectSummary[]>({
    queryKey: ['projects', scope, search],
    queryFn: () => api.get<ProjectSummary[]>('/projects', { scope, limit: 100, q: search.trim() || undefined }),
    retry: false
  });

  const invalidate = () => queryClient.invalidateQueries({ queryKey: ['projects'] });

  const createMutation = useMutation({
    mutationFn: (title: string) => api.post<ProjectSummary>('/projects', { title }),
    onSuccess: async (project) => {
      setCreating(false);
      setNewTitle('');
      await invalidate();
      navigate(`/p/${project.id}`);
    },
    onError: (e) => toast.push(e instanceof Error ? e.message : '创建失败', 'danger')
  });

  const patchMutation = useMutation({
    mutationFn: ({ id, body }: { id: string; body: Record<string, unknown> }) => api.patch(`/projects/${id}`, body),
    onSuccess: invalidate,
    onError: (e) => toast.push(e instanceof Error ? e.message : '操作失败', 'danger')
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api.del(`/projects/${id}`),
    onSuccess: invalidate,
    onError: (e) => toast.push(e instanceof Error ? e.message : '删除失败', 'danger')
  });

  const restoreMutation = useMutation({
    mutationFn: (id: string) => api.post(`/projects/${id}/restore`),
    onSuccess: invalidate,
    onError: (e) => toast.push(e instanceof Error ? e.message : '恢复失败', 'danger')
  });

  const projects = useMemo(() => projectsQuery.data ?? [], [projectsQuery.data]);

  const openProject = async (project: ProjectSummary) => {
    const flushed = await flushAllDrafts();
    if (!flushed) {
      setFlushFailure(useCanvasStore.getState().drafts);
      toast.push('有待保存的修改未能提交，已停留在当前页面。可复制草稿后再切换项目。', 'danger');
      return;
    }
    navigate(`/p/${project.id}`);
  };

  const logout = async () => {
    try {
      await session.signOut();
      navigate('/login', { replace: true });
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '退出登录失败', 'danger');
    }
  };

  return (
    <div className="flex h-full flex-col bg-canvas">
      <header className="flex min-h-12 shrink-0 flex-wrap items-center gap-2 border-b border-line bg-panel px-3 py-1.5">
        <span className="text-[14px] font-semibold text-ink">LayerPier</span>
        <span className="hidden text-[12px] text-muted sm:inline">工作台</span>
        <div className="ml-auto flex flex-wrap items-center gap-1 sm:gap-2">
          <ModelSettings />
          {session.user?.platformRole === 'admin' ? (
            <Button size="sm" variant="ghost" onClick={() => navigate('/admin')}>
              管理后台
            </Button>
          ) : null}
          <span className="hidden text-[12px] text-muted sm:inline">{session.user?.displayName}</span>
          <Button size="sm" variant="ghost" onClick={() => void logout()}>
            <LogOut size={13} /> 退出登录
          </Button>
        </div>
      </header>

      <div className="flex min-h-0 flex-1 flex-col sm:flex-row">
        <nav className="flex shrink-0 gap-1 overflow-x-auto whitespace-nowrap border-r border-line bg-panel p-2 sm:w-40 sm:flex-col">
          {SCOPES.map((item) => (
            <button
              key={item.key}
              type="button"
              onClick={() => setScope(item.key)}
              className={`rounded-md px-2 py-1.5 text-left text-[12px] ${scope === item.key ? 'bg-panel-3 text-ink' : 'text-muted hover:text-ink'}`}
            >
              {item.label}
            </button>
          ))}
        </nav>

        <main className="scroll-thin min-w-0 flex-1 overflow-y-auto p-3 sm:p-5">
          <div className="mb-4 flex items-center gap-3">
            <div className="relative min-w-0 flex-1 sm:max-w-64">
              <Search size={13} className="absolute left-2 top-1/2 -translate-y-1/2 text-faint" />
              <TextInput
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜索项目名称"
                className="pl-7"
              />
            </div>
            <Button variant="primary" onClick={() => setCreating(true)}>
              <Plus size={13} /> 新建项目
            </Button>
            {projectsQuery.isFetching ? <Spinner /> : null}
          </div>

          {projectsQuery.isError ? (
            <EmptyState title="项目列表加载失败" hint="请确认服务端已启动，然后重试。" />
          ) : null}
          {!projectsQuery.isError && !projects.length ? (
            <EmptyState title="这里还没有项目" hint="点击「新建项目」开始第一个图像工作台。" />
          ) : null}

          <div className="grid grid-cols-[repeat(auto-fill,minmax(240px,1fr))] gap-3">
            {projects.map((project) => (
              <div key={project.id} className="panel overflow-hidden rounded-lg">
                <button
                  type="button"
                  className="flex h-28 w-full items-center justify-center overflow-hidden bg-canvas-2"
                  onClick={() => void openProject(project)}
                  title="打开项目"
                >
                  {project.coverThumbUrl ? (
                    <img src={project.coverThumbUrl} alt="" className="h-full w-full object-cover" />
                  ) : (
                    <span className="text-[12px] text-faint">暂无封面</span>
                  )}
                </button>
                <div className="p-2">
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      className="min-w-0 flex-1 truncate text-left text-[13px] text-ink"
                      onClick={() => void openProject(project)}
                    >
                      {project.title}
                    </button>
                    <button
                      type="button"
                      aria-label="收藏"
                      className={project.favorite ? 'text-warn' : 'text-faint hover:text-warn'}
                      onClick={() => patchMutation.mutate({ id: project.id, body: { favorite: !project.favorite } })}
                    >
                      <Star size={13} />
                    </button>
                  </div>
                  <p className="mt-0.5 text-[11px] text-faint">
                    {project.nodeCount} 个节点 · {project.memberCount} 位成员
                  </p>
                  <div className="mt-1.5 flex flex-wrap items-center gap-1">
                    {project.archivedAt ? <Badge tone="warn">已归档</Badge> : null}
                    {project.deletedAt ? <Badge tone="danger">回收站</Badge> : null}
                    <Badge tone="neutral">
                      {project.role === 'owner' ? '所有者' : project.role === 'editor' ? '编辑者' : '查看者'}
                    </Badge>
                    <span className="ml-auto flex items-center gap-1">
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          setRenaming(project);
                          setRenameValue(project.title);
                        }}
                      >
                        重命名
                      </Button>
                      {project.deletedAt ? (
                        <Button size="sm" variant="ghost" onClick={() => restoreMutation.mutate(project.id)}>
                          <RotateCcw size={12} />
                        </Button>
                      ) : (
                        <>
                          <Button
                            size="sm"
                            variant="ghost"
                            title={project.archivedAt ? '取消归档' : '归档'}
                            onClick={() => patchMutation.mutate({ id: project.id, body: { archived: !project.archivedAt } })}
                          >
                            <Archive size={12} />
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            title="移入回收站"
                            onClick={() => deleteMutation.mutate(project.id)}
                          >
                            <Trash2 size={12} />
                          </Button>
                        </>
                      )}
                    </span>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </main>
      </div>

      <Modal
        open={creating}
        onOpenChange={setCreating}
        title="新建项目"
        description="新项目默认为私有，仅你可见，之后可在成员面板邀请同企业成员。"
        footer={
          <>
            <Button onClick={() => setCreating(false)}>取消</Button>
            <Button variant="primary" disabled={!newTitle.trim() || createMutation.isPending} onClick={() => createMutation.mutate(newTitle.trim())}>
              创建
            </Button>
          </>
        }
      >
        <TextInput
          autoFocus
          value={newTitle}
          onChange={(e) => setNewTitle(e.target.value)}
          placeholder="项目名称"
          onKeyDown={(e) => {
            if (e.key === 'Enter' && newTitle.trim()) createMutation.mutate(newTitle.trim());
          }}
        />
      </Modal>

      {flushFailure ? <FlushFailureDialog drafts={flushFailure} onClose={() => setFlushFailure(null)} /> : null}

      <Modal
        open={renaming !== null}
        onOpenChange={(open) => {
          if (!open) setRenaming(null);
        }}
        title="重命名项目"
        footer={
          <>
            <Button onClick={() => setRenaming(null)}>取消</Button>
            <Button
              variant="primary"
              onClick={() => {
                if (renaming && renameValue.trim()) {
                  patchMutation.mutate({ id: renaming.id, body: { title: renameValue.trim() } });
                }
                setRenaming(null);
              }}
            >
              保存
            </Button>
          </>
        }
      >
        <TextInput autoFocus value={renameValue} onChange={(e) => setRenameValue(e.target.value)} />
      </Modal>
    </div>
  );
}
