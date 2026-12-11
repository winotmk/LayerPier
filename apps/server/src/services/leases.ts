import { randomUUID } from 'node:crypto';
import type { AppContext } from '../context.js';
import { err } from '@aiw/domain';

export const LEASE_TTL_SEC = 30;

export interface LeaseRow {
  node_id: string;
  user_id: string;
  tab_id: string;
  lease_id: string;
  expires_at: Date;
  display_name?: string;
}

/** 原子获取一组节点租约：全部成功或全部失败。 */
export async function acquireLeases(
  ctx: AppContext,
  userId: string,
  projectId: string,
  nodeIds: string[],
  tabId: string
): Promise<{ leaseId: string; expiresAt: string; nodes: string[] }> {
  const ids = [...new Set(nodeIds)].sort();
  const client = await ctx.pool.connect();
  const leaseId = randomUUID();
  try {
    await client.query('begin');
    const acquired: string[] = [];
    for (const nodeId of ids) {
      const node = await client.query('select id from nodes where id = $1 and project_id = $2 and deleted_at is null', [nodeId, projectId]);
      if (!node.rows[0]) throw err.notFound('节点不存在或已删除');
      const res = await client.query<{ node_id: string }>(
        `insert into node_leases (node_id, project_id, user_id, tab_id, lease_id, expires_at)
         values ($1,$2,$3,$4,$5, now() + interval '${LEASE_TTL_SEC} seconds')
         on conflict (node_id) do update
           set user_id = excluded.user_id, tab_id = excluded.tab_id, lease_id = excluded.lease_id, expires_at = excluded.expires_at
         where node_leases.expires_at <= now()
            or (node_leases.user_id = excluded.user_id and node_leases.tab_id = excluded.tab_id)
         returning node_id`,
        [nodeId, projectId, userId, tabId, leaseId]
      );
      if (!res.rows[0]) {
        const holder = await client.query<LeaseRow & { display_name: string }>(
          `select l.*, u.display_name from node_leases l join users u on u.id = l.user_id where l.node_id = $1`,
          [nodeId]
        );
        const h = holder.rows[0];
        throw err.locked(`节点正由 ${h?.display_name ?? '其他成员'} 编辑`, {
          details: { nodeId, holderId: h?.user_id, holderName: h?.display_name, expiresAt: h?.expires_at }
        });
      }
      acquired.push(nodeId);
    }
    await client.query('commit');
    const expiresAt = new Date(ctx.now().getTime() + LEASE_TTL_SEC * 1000).toISOString();
    for (const nodeId of acquired) {
      ctx.hub.broadcastLease(projectId, nodeId, {
        nodeId,
        userId,
        displayName: '',
        tabId,
        leaseId,
        expiresAt
      });
    }
    return { leaseId, expiresAt, nodes: acquired };
  } catch (e) {
    await client.query('rollback');
    throw e;
  } finally {
    client.release();
  }
}

export async function renewLease(ctx: AppContext, userId: string, leaseId: string): Promise<{ expiresAt: string }> {
  const res = await ctx.pool.query<{ expires_at: Date }>(
    `update node_leases set expires_at = now() + interval '${LEASE_TTL_SEC} seconds'
      where lease_id = $1 and user_id = $2 and expires_at > now()
      returning expires_at`,
    [leaseId, userId]
  );
  const row = res.rows[0];
  if (!row) throw err.locked('租约已过期或被他人取得，请重新获取编辑锁');
  return { expiresAt: row.expires_at.toISOString() };
}

export async function releaseLease(ctx: AppContext, userId: string, leaseId: string): Promise<void> {
  const res = await ctx.pool.query<{ node_id: string; project_id: string }>(
    'delete from node_leases where lease_id = $1 and user_id = $2 returning node_id, project_id',
    [leaseId, userId]
  );
  for (const row of res.rows) {
    ctx.hub.broadcastLease(row.project_id, row.node_id, null);
  }
}

export async function listLeases(ctx: AppContext, projectId: string) {
  const res = await ctx.pool.query<LeaseRow & { display_name: string }>(
    `select l.*, u.display_name from node_leases l join users u on u.id = l.user_id
      where l.project_id = $1 and l.expires_at > now()`,
    [projectId]
  );
  return res.rows.map((r) => ({
    nodeId: r.node_id,
    userId: r.user_id,
    displayName: r.display_name,
    tabId: r.tab_id,
    leaseId: r.lease_id,
    expiresAt: r.expires_at.toISOString()
  }));
}

/** 清理过期租约（由后台任务与命令事务内联调用）。 */
export async function purgeExpiredLeases(ctx: AppContext): Promise<number> {
  const res = await ctx.pool.query<{ node_id: string; project_id: string }>(
    'delete from node_leases where expires_at <= now() returning node_id, project_id'
  );
  for (const row of res.rows) ctx.hub.broadcastLease(row.project_id, row.node_id, null);
  return res.rowCount ?? 0;
}
