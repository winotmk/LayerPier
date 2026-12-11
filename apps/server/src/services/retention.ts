import type { AppContext } from '../context.js';
import { ACTIVE_JOB_STATUSES } from './access.js';

export interface RetentionResult {
  events: number;
  receipts: number;
  audit: number;
  projects: number;
  files: number;
}

/**
 * 保留期清理：事件与命令回执 30 天、审计 180 天、回收站项目 30 天后物理删除。
 * 回收站清理会连同图片文件一起删除，且跳过仍有活动任务的项目。
 */
export async function runRetention(ctx: AppContext): Promise<RetentionResult> {
  const events = await ctx.pool.query("delete from project_events where created_at < now() - interval '30 days'");
  const receipts = await ctx.pool.query("delete from command_receipts where created_at < now() - interval '30 days'");
  const audit = await ctx.pool.query("delete from audit_logs where created_at < now() - interval '180 days'");

  const expired = await ctx.pool.query<{ id: string }>(
    `select id from projects
      where deleted_at < now() - interval '30 days'
        and not exists (select 1 from jobs j where j.project_id = projects.id and j.status = any($1::text[]))`,
    [ACTIVE_JOB_STATUSES]
  );

  let files = 0;
  for (const row of expired.rows) {
    const fileRes = await ctx.pool.query<{ storage_key: string; variants: Record<string, { key: string }> }>(
      'select storage_key, variants from files where project_id = $1',
      [row.id]
    );
    for (const f of fileRes.rows) {
      const keys = [f.storage_key, ...Object.values(f.variants ?? {}).map((v) => v.key)];
      for (const key of keys) await ctx.storage.remove(key).catch(() => undefined);
      files += 1;
    }
    await ctx.pool.query('delete from projects where id = $1', [row.id]);
  }

  return {
    events: events.rowCount ?? 0,
    receipts: receipts.rowCount ?? 0,
    audit: audit.rowCount ?? 0,
    projects: expired.rows.length,
    files
  };
}
