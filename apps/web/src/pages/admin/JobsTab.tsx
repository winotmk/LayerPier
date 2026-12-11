import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { JobDTO, JobStatus } from '@aiw/contracts';
import { api } from '../../lib/api';
import { formatDateTime } from '../../lib/format';
import { Badge, Button, EmptyState, Field, Modal, Select, TextArea, useToast } from '../../components/ui';

/** 用量汇总行：契约中以 UsageRowSchema 描述，未导出类型别名，这里按字段本地声明。 */
interface UsageRow {
  userId: string | null;
  userName: string | null;
  projectId: string | null;
  channelId: string | null;
  channelName: string | null;
  modelAlias: string | null;
  status: JobStatus;
  jobs: number;
  requestedImages: number;
  succeededImages: number;
  estimatedAmount: string | null;
  reportedAmount: string | null;
  unknownAmountJobs: number;
  currency: string | null;
}

export function JobsTab() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [resolving, setResolving] = useState<JobDTO | null>(null);
  const [action, setAction] = useState<'markFailed' | 'abandon' | 'markSucceeded'>('markFailed');
  const [reason, setReason] = useState('');

  const jobsQuery = useQuery<JobDTO[]>({
    queryKey: ['admin', 'jobs'],
    queryFn: () => api.get<JobDTO[]>('/admin/jobs'),
    retry: false
  });

  const usageQuery = useQuery<UsageRow[]>({
    queryKey: ['admin', 'usage'],
    queryFn: () => api.get<UsageRow[]>('/admin/usage'),
    retry: false
  });

  const resolve = useMutation({
    mutationFn: ({ id, body }: { id: string; body: unknown }) => api.post(`/admin/jobs/${id}/resolve`, body),
    onSuccess: async () => {
      setResolving(null);
      setReason('');
      toast.push('已处理该任务', 'ok');
      await queryClient.invalidateQueries({ queryKey: ['admin'] });
    },
    onError: (e) => toast.push(e instanceof Error ? e.message : '处理失败', 'danger')
  });

  const jobs = jobsQuery.data ?? [];
  const usage = usageQuery.data ?? [];

  return (
    <div>
      <h2 className="mb-3 text-[14px] font-semibold text-ink">任务与用量</h2>
      {jobsQuery.isError ? (
        <EmptyState title="接口暂不可用" hint="GET /api/v1/admin/jobs 尚未实现或返回异常，任务列表无法在此查看。" />
      ) : null}
      {!jobsQuery.isError ? (
        <div className="panel mb-4 overflow-hidden rounded-lg">
          <table className="w-full text-left text-[12px]">
            <thead className="bg-panel-2 text-muted">
              <tr>
                <th className="px-3 py-2 font-medium">用户</th>
                <th className="px-3 py-2 font-medium">模型</th>
                <th className="px-3 py-2 font-medium">状态</th>
                <th className="px-3 py-2 font-medium">请求 / 成功</th>
                <th className="px-3 py-2 font-medium">时间</th>
                <th className="px-3 py-2 font-medium">操作</th>
              </tr>
            </thead>
            <tbody>
              {jobs.map((job) => (
                <tr key={job.id} className="border-t border-line">
                  <td className="px-3 py-2 text-ink">{job.userName}</td>
                  <td className="px-3 py-2 text-muted">{job.modelAlias}</td>
                  <td className="px-3 py-2">
                    <Badge
                      tone={
                        job.status === 'succeeded'
                          ? 'ok'
                          : job.status === 'failed'
                            ? 'danger'
                            : job.status === 'unknown'
                              ? 'warn'
                              : 'neutral'
                      }
                    >
                      {job.status}
                    </Badge>
                  </td>
                  <td className="px-3 py-2 text-muted">
                    {job.requestedCount} / {job.resultVersionIds?.length ?? 0}
                  </td>
                  <td className="px-3 py-2 text-faint">{formatDateTime(job.createdAt)}</td>
                  <td className="px-3 py-2">
                    {job.status === 'unknown' ? (
                      <Button size="sm" variant="ghost" onClick={() => setResolving(job)}>
                        核对处理
                      </Button>
                    ) : null}
                  </td>
                </tr>
              ))}
              {!jobs.length ? (
                <tr>
                  <td colSpan={6} className="px-3 py-6 text-center text-faint">
                    暂无任务记录
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      ) : null}

      {usageQuery.isError ? (
        <EmptyState title="接口暂不可用" hint="GET /api/v1/admin/usage 尚未实现或返回异常，用量汇总无法在此查看。" />
      ) : null}
      {!usageQuery.isError ? (
        <div className="panel overflow-hidden rounded-lg">
          <table className="w-full text-left text-[12px]">
            <thead className="bg-panel-2 text-muted">
              <tr>
                <th className="px-3 py-2 font-medium">用户 / 渠道</th>
                <th className="px-3 py-2 font-medium">模型</th>
                <th className="px-3 py-2 font-medium">状态</th>
                <th className="px-3 py-2 font-medium">任务 / 成功张数</th>
                <th className="px-3 py-2 font-medium">估算 / 实报费用</th>
              </tr>
            </thead>
            <tbody>
              {usage.map((row, index) => (
                <tr key={String(index)} className="border-t border-line">
                  <td className="px-3 py-2 text-ink">
                    {row.userName ?? '—'} / {row.channelName ?? '—'}
                  </td>
                  <td className="px-3 py-2 text-muted">{row.modelAlias ?? '—'}</td>
                  <td className="px-3 py-2 text-muted">{row.status}</td>
                  <td className="px-3 py-2 text-muted">
                    {row.jobs} / {row.succeededImages}
                  </td>
                  <td className="px-3 py-2 text-muted">
                    {row.estimatedAmount ?? '未知'} / {row.reportedAmount ?? '未知'}
                    {row.unknownAmountJobs ? <span className="ml-1 text-warn">{row.unknownAmountJobs} 条未知金额</span> : null}
                  </td>
                </tr>
              ))}
              {!usage.length ? (
                <tr>
                  <td colSpan={5} className="px-3 py-6 text-center text-faint">
                    暂无用量记录
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      ) : null}

      <Modal
        open={resolving !== null}
        onOpenChange={(open) => {
          if (!open) setResolving(null);
        }}
        title="核对未知结果任务"
        description="未知结果不能自动重发。请写明核对依据后选择处理方式。"
        footer={
          <>
            <Button onClick={() => setResolving(null)}>取消</Button>
            <Button
              variant="primary"
              disabled={reason.trim().length < 3 || resolve.isPending}
              onClick={() => resolving && resolve.mutate({ id: resolving.id, body: { action, reason: reason.trim() } })}
            >
              提交处理
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-2">
          <Field label="处理方式">
            <Select value={action} onChange={(e) => setAction(e.target.value as 'markFailed' | 'abandon' | 'markSucceeded')}>
              <option value="markFailed">标记为失败</option>
              <option value="abandon">放弃该任务</option>
              <option value="markSucceeded">标记为成功</option>
            </Select>
          </Field>
          <Field label="依据说明" hint="至少 3 个字符，会写入审计日志">
            <TextArea rows={3} value={reason} onChange={(e) => setReason(e.target.value)} />
          </Field>
        </div>
      </Modal>
    </div>
  );
}
