import { useQuery } from '@tanstack/react-query';
import type { AdminHealth, AuditEntry } from '@aiw/contracts';
import { api } from '../../lib/api';
import { formatDateTime } from '../../lib/format';
import { EmptyState } from '../../components/ui';

export function AuditTab() {
  const auditQuery = useQuery<AuditEntry[]>({
    queryKey: ['admin', 'audit'],
    queryFn: () => api.get<AuditEntry[]>('/admin/audit'),
    retry: false
  });

  const entries = auditQuery.data ?? [];

  return (
    <div>
      <h2 className="mb-3 text-[14px] font-semibold text-ink">审计</h2>
      {auditQuery.isError ? (
        <EmptyState title="接口暂不可用" hint="GET /api/v1/admin/audit 尚未实现或返回异常，审计日志无法在此查看。" />
      ) : null}
      {!auditQuery.isError ? (
        <div className="panel overflow-hidden rounded-lg">
          <table className="w-full text-left text-[12px]">
            <thead className="bg-panel-2 text-muted">
              <tr>
                <th className="px-3 py-2 font-medium">时间</th>
                <th className="px-3 py-2 font-medium">操作者</th>
                <th className="px-3 py-2 font-medium">动作</th>
                <th className="px-3 py-2 font-medium">资源</th>
                <th className="px-3 py-2 font-medium">追踪号</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((entry) => (
                <tr key={entry.id} className="border-t border-line">
                  <td className="px-3 py-2 text-faint">{formatDateTime(entry.createdAt)}</td>
                  <td className="px-3 py-2 text-ink">{entry.actorName ?? '系统'}</td>
                  <td className="px-3 py-2 text-muted">{entry.action}</td>
                  <td className="px-3 py-2 text-muted">
                    {entry.resourceType}
                    {entry.resourceId ? ' · ' + entry.resourceId.slice(0, 8) : ''}
                  </td>
                  <td className="px-3 py-2 text-faint">{entry.traceId ?? '—'}</td>
                </tr>
              ))}
              {!entries.length ? (
                <tr>
                  <td colSpan={5} className="px-3 py-6 text-center text-faint">
                    暂无审计记录
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      ) : null}
    </div>
  );
}

export function HealthTab() {
  const healthQuery = useQuery<AdminHealth>({
    queryKey: ['admin', 'health'],
    queryFn: () => api.get<AdminHealth>('/admin/health'),
    retry: false
  });

  const health = healthQuery.data;

  const items: Array<[string, string]> = health
    ? [
        ['构建版本', health.appVersion],
        ['数据库迁移版本', health.migrationVersion ?? '未知'],
        ['队列长度', String(health.queueLength)],
        ['队列最老等待', health.oldestQueuedAgeSec === null ? '未知' : health.oldestQueuedAgeSec + 's'],
        ['Worker 心跳', health.workerHeartbeatAt ? formatDateTime(health.workerHeartbeatAt) : '无'],
        ['Worker 存活', health.workerAlive ? '是' : '否'],
        [
          '数据卷可用',
          health.dataVolumeFreeBytes === null ? '未知' : (health.dataVolumeFreeBytes / 1024 ** 3).toFixed(1) + ' GiB'
        ],
        ['磁盘告警', health.diskWarning],
        ['最近备份', health.lastBackupAt ? formatDateTime(health.lastBackupAt) : '无'],
        ['上传暂停', health.uploadsPaused ? '是' : '否'],
        ['活动任务', String(health.activeJobs)]
      ]
    : [];

  return (
    <div>
      <h2 className="mb-3 text-[14px] font-semibold text-ink">系统运维摘要</h2>
      {healthQuery.isError ? (
        <EmptyState title="接口暂不可用" hint="GET /api/v1/admin/health 尚未实现或返回异常，运维摘要无法在此查看。" />
      ) : null}
      {health ? (
        <div className="panel rounded-lg p-4">
          <dl className="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-3">
            {items.map(([label, value]) => (
              <div key={label} className="rounded border border-line bg-canvas-2 px-3 py-2">
                <dt className="text-[11px] text-faint">{label}</dt>
                <dd className="mt-0.5 text-[13px] text-ink">{value}</dd>
              </div>
            ))}
          </dl>
        </div>
      ) : null}
    </div>
  );
}
