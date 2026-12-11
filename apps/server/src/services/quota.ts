import type { AppContext } from '../context.js';
import { err } from '@aiw/domain';

/** 统一企业时区日界。 */
export function todayInTz(ctx: AppContext, now = ctx.now()): string {
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: ctx.cfg.timezone, year: 'numeric', month: '2-digit', day: '2-digit' });
  return fmt.format(now);
}

export async function reserveQuota(
  q: { query: (text: string, values?: unknown[]) => Promise<{ rows: any[] }> },
  userId: string,
  day: string,
  count: number,
  limit: number | null
): Promise<void> {
  if (limit === null) return;
  const res = await q.query(
    `insert into quota_daily (user_id, day, reserved, settled) values ($1,$2,$3,0)
     on conflict (user_id, day) do update set reserved = quota_daily.reserved + $3
     returning reserved, settled`,
    [userId, day, count]
  );
  const row = res.rows[0];
  if (Number(row.reserved) + Number(row.settled) > limit) {
    // 回滚本次预留由外层事务处理
    throw err.rateLimited(`今日生成张数已达上限（${limit} 张）`);
  }
}

export async function settleQuota(
  q: { query: (text: string, values?: unknown[]) => Promise<{ rows: any[] }> },
  userId: string,
  day: string,
  reservedCount: number,
  settledCount: number
): Promise<void> {
  await q.query(
    `insert into quota_daily (user_id, day, reserved, settled) values ($1,$2,0,$3)
     on conflict (user_id, day) do update
       set reserved = greatest(0, quota_daily.reserved - $4),
           settled = quota_daily.settled + $3`,
    [userId, day, settledCount, reservedCount]
  );
}

export async function releaseQuota(
  q: { query: (text: string, values?: unknown[]) => Promise<{ rows: any[] }> },
  userId: string,
  day: string,
  count: number
): Promise<void> {
  await q.query(
    `update quota_daily set reserved = greatest(0, reserved - $3) where user_id = $1 and day = $2`,
    [userId, day, count]
  );
}
