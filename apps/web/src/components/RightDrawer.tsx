import { useQuery } from '@tanstack/react-query';
import {
  AlertTriangle,
  Ban,
  CheckCircle2,
  Clock,
  Copy,
  Download,
  Loader2,
  UserPlus,
  Users,
  X
} from 'lucide-react';
import { useMemo, useState } from 'react';
import type { DirectoryEntry, JobDTO, JobStatus, Member, VersionDTO } from '@aiw/contracts';
import { api, ApiError } from '../lib/api';
import { useCanvasStore } from '../state/canvas';
import { useSession } from '../state/session';
import { downloadFileName, extensionOf, formatDateTime, formatRelative } from '../lib/format';
import { Badge, Button, EmptyState, Modal, Select, Spinner, TextInput, useToast } from './ui';
import { Lightbox } from './Lightbox';
import { DeleteVersion, useVersions } from './VersionStrip';

export type DrawerTab = 'jobs' | 'members';

export interface RightDrawerProps {
  projectId: string;
  tab: DrawerTab | null;
  nodeId: string | null;
  onTabChange: (tab: DrawerTab | null) => void;
  onClose: () => void;
}

const JOB_STATUS_META: Record<JobStatus, { label: string; tone: 'neutral' | 'accent' | 'warn' | 'danger' | 'ok'; icon: typeof Clock }> = {
  queued: { label: '排队中', tone: 'neutral', icon: Clock },
  claimed: { label: '已领取', tone: 'neutral', icon: Clock },
  dispatching: { label: '正在提交', tone: 'accent', icon: Loader2 },
  running: { label: '模型执行中', tone: 'accent', icon: Loader2 },
  persisting: { label: '正在保存', tone: 'accent', icon: Loader2 },
  succeeded: { label: '成功', tone: 'ok', icon: CheckCircle2 },
  partial: { label: '部分成功', tone: 'warn', icon: AlertTriangle },
  failed: { label: '失败', tone: 'danger', icon: AlertTriangle },
  canceled: { label: '已取消', tone: 'neutral', icon: Ban },
  unknown: { label: '结果待核对', tone: 'warn', icon: AlertTriangle },
  abandoned: { label: '已放弃', tone: 'neutral', icon: Ban }
};

export function HistoryTab({ nodeId, editable }: { nodeId: string; editable: boolean }) {
  const store = useCanvasStore;
  const toast = useToast();
  const [preview, setPreview] = useState<VersionDTO | null>(null);
  const [compare, setCompare] = useState<VersionDTO[]>([]);
  const [compareMode, setCompareMode] = useState(false);
  const [restoreTarget, setRestoreTarget] = useState<VersionDTO | null>(null);
  const [restoreWithInputs, setRestoreWithInputs] = useState(false);

  const versionsQuery = useVersions(nodeId);
  const node = useCanvasStore((s) => s.display.nodes.find((n) => n.id === nodeId));
  const versions = versionsQuery.versions;

  const setCurrent = async (version: VersionDTO) => {
    try {
      await store.getState().selectVersion(version);
      toast.push(`已将 v${version.number} 设为当前输出`, 'ok');
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '版本切换失败', 'danger');
      void versionsQuery.refetch();
    }
  };

  const copyParams = async (version: VersionDTO) => {
    if (!version.configSnapshot) {
      toast.push('该版本没有可复制的生成参数', 'warn');
      return;
    }
    const text = JSON.stringify(version.configSnapshot, null, 2);
    try {
      await navigator.clipboard.writeText(text);
      toast.push('参数已复制到剪贴板', 'ok');
    } catch {
      toast.push('复制失败，请手动选择参数文本', 'warn');
    }
  };

  const toggleCompare = (version: VersionDTO) => {
    setCompare((prev) => {
      if (prev.some((v) => v.id === version.id)) return prev.filter((v) => v.id !== version.id);
      if (prev.length >= 2) return [prev[1]!, version];
      return [...prev, version];
    });
  };


  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-2 border-b border-line px-3 py-2">
        <span className="text-[12px] text-muted">历史版本</span>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            setCompareMode((v) => !v);
            setCompare([]);
          }}
        >
          {compareMode ? '退出对比' : '双图对比'}
        </Button>
      </div>

      {compareMode ? (
        <div className="border-b border-line p-2">
          {compare.length === 0 ? (
            <p className="px-1 py-2 text-[12px] text-faint">勾选两个版本进行并排对比</p>
          ) : (
            <div className="grid grid-cols-2 gap-2">
              {compare.map((version) => (
                <div key={version.id} className="rounded border border-line bg-canvas-2 p-1">
                  <img src={version.previewUrl} alt={`v${version.number}`} className="h-32 w-full rounded object-contain" />
                  <p className="mt-1 text-center text-[11px] text-muted">v{version.number}</p>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : null}

      <div className="scroll-thin flex-1 overflow-y-auto p-2">
        {versionsQuery.isPending ? <p className="px-1 py-2 text-[12px] text-faint">加载中…</p> : null}
        {versionsQuery.isError && <Button onClick={() => void versionsQuery.refetch()}>重新加载版本</Button>}
        {versionsQuery.isSuccess && !versions.length ? (
          <EmptyState title="还没有历史版本" hint="运行生成或上传图片后会在这里留下版本记录。" />
        ) : null}
        <ul className="flex flex-col gap-1.5">
          {versions.map((version) => {
            const isCurrent = node?.currentVersionId === version.id;
            return (
              <li key={version.id} className="rounded border border-line bg-canvas-2 p-1.5">
                <div className="flex items-start gap-2">
                  {compareMode ? (
                    <input
                      type="checkbox"
                      checked={compare.some((v) => v.id === version.id)}
                      onChange={() => toggleCompare(version)}
                      className="mt-1"
                    />
                  ) : null}
                  <button type="button" className="shrink-0" onClick={() => setPreview(version)} title="预览大图">
                    <img src={version.thumbUrl} alt={`v${version.number}`} className="h-14 w-14 rounded object-cover" />
                  </button>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1">
                      <span className="text-[12px] text-ink">v{version.number}</span>
                      {isCurrent ? <Badge tone="accent">当前</Badge> : null}
                      {version.basedOnOldConfig ? <Badge tone="warn">基于旧配置</Badge> : null}
                    </div>
                    <p className="truncate text-[11px] text-faint">
                      {version.creatorName ?? '未知运行者'} · {formatRelative(version.createdAt)}
                    </p>
                    {version.configSnapshot?.prompt ? (
                      <p className="mt-0.5 line-clamp-2 text-[11px] text-muted">{version.configSnapshot.prompt}</p>
                    ) : null}
                    <div className="mt-1 flex flex-wrap items-center gap-1">
                      <Button size="sm" variant="ghost" disabled={!editable || isCurrent} onClick={() => void setCurrent(version)}>
                        设为当前
                      </Button>
                      {editable && <DeleteVersion version={version} current={isCurrent} />}
                      {version.configSnapshot && <Button size="sm" variant="ghost" onClick={() => void copyParams(version)}>
                        <Copy size={11} /> 复制参数
                      </Button>}
                      {editable && version.configSnapshot && node?.type === 'generate' ? (
                        <Button size="sm" variant="ghost" onClick={() => setRestoreTarget(version)}>
                          恢复配置
                        </Button>
                      ) : null}
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() =>
                          setPreview({
                            ...version,
                            previewUrl: version.previewUrl
                          })
                        }
                      >
                        查看输入
                      </Button>
                      <a
                        href={version.originalUrl}
                        download={downloadFileName(store.getState().title, node?.name ?? '节点', version.number, extensionOf('image/png'))}
                        className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-[12px] text-muted hover:bg-panel-2 hover:text-ink"
                      >
                        <Download size={11} /> 下载原图
                      </a>
                    </div>
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
        {versionsQuery.hasNextPage && <Button className="mt-2 w-full" disabled={versionsQuery.isFetchingNextPage}
          onClick={() => void versionsQuery.fetchNextPage()}>加载更早的版本</Button>}
      </div>

      <Modal
        open={restoreTarget !== null}
        onOpenChange={(open) => {
          if (!open) setRestoreTarget(null);
        }}
        title="恢复历史配置"
        description="恢复只改写参数草稿，不会自动触发生成；请先确认差异。"
        footer={
          <>
            <Button onClick={() => setRestoreTarget(null)}>取消</Button>
            <Button
              variant="primary"
              onClick={() => {
                if (!restoreTarget || !nodeId) return;
                void store
                  .getState()
                  .enqueue(
                    'node.restoreConfig',
                    { nodeId, versionId: restoreTarget.id, withInputs: restoreWithInputs },
                    { expectedRevs: { [nodeId]: node?.contentRev ?? 0 }, label: '恢复历史配置' }
                  )
                  .then(() => {
                    setRestoreTarget(null);
                    toast.push('已恢复该版本的配置到草稿', 'ok');
                  })
                  .catch(() => undefined);
              }}
            >
              确认恢复
            </Button>
          </>
        }
      >
        {(() => {
          const current = (node?.params ?? {}) as Record<string, unknown>;
          const historic = (restoreTarget?.configSnapshot ?? {}) as unknown as Record<string, unknown>;
          const fields: Array<[string, string]> = [
            ['prompt', '提示词'],
            ['negativePrompt', '负面词'],
            ['size', '尺寸'],
            ['quality', '质量'],
            ['count', '张数'],
            ['seed', 'seed'],
            ['transparent', '透明背景']
          ];
          return (
            <div className="flex flex-col gap-1.5">
              {fields.map(([key, label]) => {
                const now = current[key];
                const then = historic[key];
                const changed = JSON.stringify(now ?? null) !== JSON.stringify(then ?? null);
                return (
                  <div key={key} className={`rounded border px-2 py-1 text-[12px] ${changed ? 'border-warn/40 bg-warn/10' : 'border-line bg-canvas-2'}`}>
                    <span className="text-muted">{label}</span>
                    <span className="ml-2 text-ink">{String(now ?? '未设置')}</span>
                    {changed ? (
                      <>
                        <span className="ml-2 text-faint">→</span>
                        <span className="ml-2 text-warn">{String(then ?? '未设置')}</span>
                      </>
                    ) : null}
                  </div>
                );
              })}
              <label className="mt-1 flex items-center gap-2 text-[12px] text-muted">
                <input type="checkbox" checked={restoreWithInputs} onChange={(e) => setRestoreWithInputs(e.target.checked)} />
                同时把历史参考固定在当时版本
              </label>
            </div>
          );
        })()}
      </Modal>

      <Lightbox
        open={preview !== null}
        onOpenChange={(open) => {
          if (!open) setPreview(null);
        }}
        url={preview?.previewUrl ?? null}
        title={preview ? `v${preview.number}${node ? ` · ${node.name}` : ''}` : ''}
        footer={
          preview ? (
            <>
              <span className="text-[12px] text-muted">
                {preview.width}×{preview.height} · {formatDateTime(preview.createdAt)}
              </span>
              {preview.inputs.length ? (
                <span className="text-[12px] text-faint">
                  输入：{preview.inputs.map((i) => `#${i.position + 1}`).join('、')}
                </span>
              ) : (
                <span className="text-[12px] text-faint">无参考输入</span>
              )}
              <Button size="sm" disabled={!editable || node?.currentVersionId === preview.id} onClick={() => void setCurrent(preview)}>
                设为当前
              </Button>
            </>
          ) : null
        }
      />
    </div>
  );
}

function JobsTab({ projectId, nodeId }: { projectId: string; nodeId: string | null }) {
  const store = useCanvasStore;
  const toast = useToast();
  const session = useSession();

  const jobsQuery = useQuery<JobDTO[]>({
    queryKey: ['jobs', projectId],
    queryFn: () => api.get<JobDTO[]>(`/projects/${projectId}/jobs`),
    retry: false
  });

  const jobs = jobsQuery.data ?? [];
  const nodes = useCanvasStore((s) => s.display.nodes);
  const canEdit = useCanvasStore((s) => s.role === 'editor' || s.role === 'owner');

  const cancel = async (job: JobDTO) => {
    try {
      await api.post(`/jobs/${job.id}/cancel`);
      toast.push('已请求取消任务', 'ok');
      await jobsQuery.refetch();
    } catch (e) {
      toast.push(e instanceof Error ? e.message : '取消失败', 'danger');
    }
  };

  if (jobsQuery.isError) {
    return (
      <EmptyState
        title="任务列表暂不可用"
        hint={jobsQuery.error instanceof Error ? jobsQuery.error.message : '读取任务列表失败'}
        action={<Button size="sm" onClick={() => void jobsQuery.refetch()}>重试</Button>}
      />
    );
  }

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-2 border-b border-line px-3 py-2">
        <span className="text-[12px] text-muted">任务</span>
        {jobsQuery.isFetching ? <Spinner /> : null}
      </div>
      <div className="scroll-thin flex-1 overflow-y-auto p-2">
        {!jobs.length ? <EmptyState title="当前项目没有任务记录" /> : null}
        <ul className="flex flex-col gap-1.5">
          {jobs.map((job) => {
            const meta = JOB_STATUS_META[job.status] ?? JOB_STATUS_META.queued;
            const Icon = meta.icon;
            const origin = nodes.find((n) => n.id === job.nodeId);
            const own = job.userId === session.user?.id;
            const canCancel = own && (job.status === 'queued' || job.status === 'claimed') && canEdit;
            return (
              <li key={job.id} className="rounded border border-line bg-canvas-2 p-2">
                <div className="flex items-center gap-2">
                  <Badge tone={meta.tone}>
                    <Icon size={11} /> {meta.label}
                  </Badge>
                  <span className="truncate text-[12px] text-ink">{origin?.name ?? job.nodeId.slice(0, 8)}</span>
                  {canCancel ? (
                    <Button size="sm" variant="ghost" className="ml-auto" onClick={() => void cancel(job)}>
                      取消
                    </Button>
                  ) : null}
                </div>
                <p className="mt-1 text-[11px] text-faint">
                  {job.userName} · {job.modelAlias} · {job.requestedCount} 张 · {formatRelative(job.createdAt)}
                </p>
                {job.status === 'unknown' ? (
                  <p className="mt-1 rounded border border-warn/40 bg-warn/10 px-2 py-1 text-[11px] text-warn">
                    结果待核对，防止重复扣费。系统不会自动重新发送，需要管理员核对后处理。
                  </p>
                ) : null}
                {job.status === 'dispatching' || job.status === 'running' ? (
                  <p className="mt-1 text-[11px] text-faint">已提交，无法保证停止或退款。</p>
                ) : null}
                {job.errorMessage ? <p className="mt-1 text-[11px] text-danger">{job.errorMessage}</p> : null}
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
}

function MembersTab({ projectId }: { projectId: string }) {
  const store = useCanvasStore;
  const toast = useToast();
  const session = useSession();
  const role = useCanvasStore((s) => s.role);
  const [search, setSearch] = useState('');
  const [directory, setDirectory] = useState<DirectoryEntry[]>([]);

  const membersQuery = useQuery<Member[]>({
    queryKey: ['members', projectId],
    queryFn: () => api.get<Member[]>(`/projects/${projectId}/members`),
    retry: false
  });

  const searchDirectory = async () => {
    try {
      const res = await api.get<DirectoryEntry[]>('/directory', { q: search });
      setDirectory(res);
    } catch (e) {
      toast.push(e instanceof Error ? e.message : '检索失败', 'danger');
    }
  };

  const setRole = async (userId: string, nextRole: 'viewer' | 'editor') => {
    try {
      await api.put(`/projects/${projectId}/members/${userId}`, { role: nextRole });
      await membersQuery.refetch();
    } catch (e) {
      toast.push(e instanceof Error ? e.message : '修改失败', 'danger');
    }
  };

  const removeMember = async (userId: string) => {
    try {
      await api.del(`/projects/${projectId}/members/${userId}`);
      await membersQuery.refetch();
    } catch (e) {
      toast.push(e instanceof Error ? e.message : '移除失败', 'danger');
    }
  };

  const addMember = async (user: DirectoryEntry) => {
    try {
      await api.put(`/projects/${projectId}/members/${user.userId}`, { role: 'editor' });
      setDirectory([]);
      setSearch('');
      await membersQuery.refetch();
    } catch (e) {
      toast.push(e instanceof Error ? e.message : '添加失败', 'danger');
    }
  };

  const members = membersQuery.data ?? [];

  return (
    <div className="flex h-full flex-col">
      <div className="border-b border-line px-3 py-2">
        <span className="text-[12px] text-muted">项目成员</span>
      </div>
      <div className="scroll-thin flex-1 overflow-y-auto p-2">
        {membersQuery.isError ? (
          <EmptyState title="成员列表暂不可用" hint="服务端成员接口返回异常，请稍后重试。" />
        ) : null}
        <ul className="flex flex-col gap-1">
          {members.map((member) => (
            <li key={member.userId} className="flex items-center gap-2 rounded border border-line bg-canvas-2 px-2 py-1.5">
              <span className="flex h-6 w-6 items-center justify-center rounded-full bg-panel-3 text-[10px] text-ink">
                {member.displayName.slice(0, 1)}
              </span>
              <div className="min-w-0 flex-1">
                <p className="truncate text-[12px] text-ink">
                  {member.displayName}
                  {member.userId === session.user?.id ? <span className="ml-1 text-[11px] text-faint">（我）</span> : null}
                </p>
                <p className="truncate text-[11px] text-faint">{member.accountTag}</p>
              </div>
              {role === 'owner' ? (
                <>
                  <Select
                    value={member.role}
                    className="h-7 w-24 py-0 text-[12px]"
                    onChange={(e) => void setRole(member.userId, e.target.value as 'viewer' | 'editor')}
                  >
                    <option value="viewer">查看者</option>
                    <option value="editor">编辑者</option>
                  </Select>
                  <button type="button" aria-label="移除成员" className="text-faint hover:text-danger" onClick={() => void removeMember(member.userId)}>
                    <X size={12} />
                  </button>
                </>
              ) : (
                <Badge tone="neutral">{member.role === 'owner' ? '所有者' : member.role === 'editor' ? '编辑者' : '查看者'}</Badge>
              )}
            </li>
          ))}
        </ul>

        {role === 'owner' ? (
          <div className="mt-3 border-t border-line pt-2">
            <div className="flex items-center gap-1">
              <TextInput
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="按姓名检索企业成员"
                className="h-7 py-0 text-[12px]"
              />
              <Button size="sm" onClick={() => void searchDirectory()}>
                <UserPlus size={12} />
              </Button>
            </div>
            <ul className="mt-1 flex flex-col gap-1">
              {directory.map((user) => (
                <li key={user.userId} className="flex items-center gap-2 rounded border border-line bg-canvas-2 px-2 py-1.5">
                  <span className="flex h-6 w-6 items-center justify-center rounded-full bg-panel-3 text-[10px] text-ink">
                    {user.displayName.slice(0, 1)}
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[12px] text-ink">{user.displayName}</p>
                    <p className="truncate text-[11px] text-faint">{user.accountTag}</p>
                  </div>
                  <Button size="sm" onClick={() => void addMember(user)}>
                    <UserPlus size={11} /> 加入
                  </Button>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function RightDrawer({ projectId, tab, nodeId, onTabChange, onClose }: RightDrawerProps) {
  if (!tab) return null;

  const tabs: Array<{ key: DrawerTab; label: string; icon: typeof Clock }> = [
    { key: 'jobs', label: '任务', icon: Clock },
    { key: 'members', label: '成员', icon: Users }
  ];

  return (
    <aside className="flex w-[320px] shrink-0 flex-col border-l border-line bg-panel">
      <div className="flex items-center gap-1 border-b border-line px-2 py-1.5">
        {tabs.map((item) => {
          const Icon = item.icon;
          const active = tab === item.key;
          return (
            <button
              key={item.key}
              type="button"
              onClick={() => onTabChange(active ? null : item.key)}
              className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[12px] ${active ? 'bg-panel-3 text-ink' : 'text-muted hover:text-ink'}`}
            >
              <Icon size={12} /> {item.label}
            </button>
          );
        })}
        <button type="button" aria-label="关闭抽屉" className="ml-auto rounded p-1 text-faint hover:text-ink" onClick={onClose}>
          <X size={13} />
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-hidden">
        {tab === 'jobs' ? <JobsTab projectId={projectId} nodeId={nodeId} /> : null}
        {tab === 'members' ? <MembersTab projectId={projectId} /> : null}
      </div>
    </aside>
  );
}
