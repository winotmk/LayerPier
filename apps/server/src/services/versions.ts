import type { VersionDTO } from '@aiw/contracts';
import type { AppContext } from '../context.js';
import type { AuthContext } from '../http.js';
import { err } from '@aiw/domain';
import { getProjectAccess } from './access.js';
import { VERSION_INPUT_SELECT, VERSION_SELECT, mapVersion, type Queryable } from './mappers.js';

export async function listVersions(
  ctx: AppContext,
  auth: AuthContext,
  nodeId: string,
  opts: { limit: number; cursor?: string }
): Promise<{ items: VersionDTO[]; nextCursor: string | null }> {
  const node = await ctx.pool.query<{ project_id: string }>('select project_id from nodes where id = $1', [nodeId]);
  if (!node.rows[0]) throw err.notFound('节点不存在');
  await getProjectAccess(ctx, auth.userId, node.rows[0].project_id);

  let before: number | null = null;
  if (opts.cursor) {
    try {
      before = Number(Buffer.from(opts.cursor, 'base64url').toString('utf8'));
    } catch {
      before = null;
    }
  }

  const params: unknown[] = [nodeId];
  let where = 'v.node_id = $1 and v.deleted_at is null';
  if (before !== null && Number.isFinite(before)) {
    params.push(before);
    where += ` and v.number < $${params.length}`;
  }
  params.push(opts.limit + 1);
  const res = await ctx.pool.query(`${VERSION_SELECT} where ${where} order by v.number desc limit $${params.length}`, params);
  const rows = res.rows.slice(0, opts.limit);
  const ids = rows.map((r) => r.id as string);
  const inputs = ids.length
    ? await ctx.pool.query(`${VERSION_INPUT_SELECT} where vi.version_id = any($1::uuid[])`, [ids])
    : { rows: [] as any[] };
  const items = rows.map((r) => mapVersion(r, inputs.rows));
  const last = rows[rows.length - 1];
  const nextCursor = res.rows.length > opts.limit && last ? Buffer.from(String(last.number), 'utf8').toString('base64url') : null;
  return { items, nextCursor };
}

export async function getVersion(ctx: AppContext, auth: AuthContext, versionId: string): Promise<VersionDTO> {
  const res = await ctx.pool.query(`${VERSION_SELECT} where v.id = $1 and v.deleted_at is null`, [versionId]);
  const row = res.rows[0];
  if (!row) throw err.notFound('版本不存在');
  await getProjectAccess(ctx, auth.userId, row.project_id as string);
  const inputs = await ctx.pool.query(`${VERSION_INPUT_SELECT} where vi.version_id = $1`, [versionId]);
  return mapVersion(row, inputs.rows);
}

/** 读取用于失效计算的全部版本输入（按版本 ID 分组）。 */
export async function loadVersionInputs(q: Queryable, versionIds: string[]): Promise<Map<string, Array<{ position: number; sourceVersionId: string }>>> {
  const map = new Map<string, Array<{ position: number; sourceVersionId: string }>>();
  if (!versionIds.length) return map;
  const res = await q.query(`${VERSION_INPUT_SELECT} where vi.version_id = any($1::uuid[])`, [versionIds]);
  for (const r of res.rows) {
    const arr = map.get(r.version_id) ?? [];
    arr.push({ position: Number(r.position), sourceVersionId: r.source_version_id });
    map.set(r.version_id, arr);
  }
  return map;
}
