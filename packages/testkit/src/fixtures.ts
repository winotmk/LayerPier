import { createHash, randomUUID } from 'node:crypto';
import type { Pool } from '@aiw/db';

export interface TestUser {
  id: string;
  openId: string;
  displayName: string;
  sessionToken: string;
  csrfToken: string;
}

export function digestToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** 直接写入一个已登录用户与会话，用于集成测试。 */
export async function createTestUser(
  pool: Pool,
  opts: { openId?: string; displayName?: string; platformRole?: 'member' | 'admin'; tenantKey?: string; appId?: string } = {}
): Promise<TestUser> {
  const openId = opts.openId ?? `ou_${randomUUID().slice(0, 8)}`;
  const displayName = opts.displayName ?? `用户${openId.slice(-4)}`;
  const tenantKey = opts.tenantKey ?? 'tenant_test';
  const appId = opts.appId ?? 'app_test';
  const userRes = await pool.query<{ id: string }>(
    `insert into users (tenant_key, app_id, open_id, display_name, account_tag, platform_role)
     values ($1,$2,$3,$4,$5,$6) returning id`,
    [tenantKey, appId, openId, displayName, openId.slice(-6), opts.platformRole ?? 'member']
  );
  const id = userRes.rows[0]!.id;
  const token = randomUUID() + randomUUID();
  const csrfToken = randomUUID();
  await pool.query(
    `insert into sessions (user_id, digest, csrf_token, expires_at, absolute_expires_at)
     values ($1,$2,$3, now() + interval '8 hours', now() + interval '24 hours')`,
    [id, digestToken(token), csrfToken]
  );
  return { id, openId, displayName, sessionToken: token, csrfToken };
}

export async function createTestProject(pool: Pool, ownerId: string, title = '测试项目'): Promise<string> {
  const res = await pool.query<{ id: string }>(
    'insert into projects (owner_id, title) values ($1,$2) returning id',
    [ownerId, title]
  );
  return res.rows[0]!.id;
}

export async function addMember(pool: Pool, projectId: string, userId: string, role: 'viewer' | 'editor'): Promise<void> {
  await pool.query('insert into project_members (project_id, user_id, role) values ($1,$2,$3)', [projectId, userId, role]);
}
