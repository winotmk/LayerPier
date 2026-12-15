import type { FastifyReply, FastifyRequest } from 'fastify';
import { digest, randomToken, safeEqual } from '../crypto.js';
import type { AppContext } from '../context.js';
import type { AuthContext } from '../http.js';
import { err } from '@aiw/domain';

export const SESSION_COOKIE = 'aiw_session';
const IDLE_HOURS = 8;
const ABSOLUTE_HOURS = 24;

export async function createSession(ctx: AppContext, userId: string, userAgent?: string): Promise<{ token: string; csrfToken: string; expiresAt: Date }> {
  const token = randomToken(32);
  const csrfToken = randomToken(24);
  const expiresAt = new Date(ctx.now().getTime() + IDLE_HOURS * 3600_000);
  const absolute = new Date(ctx.now().getTime() + ABSOLUTE_HOURS * 3600_000);
  await ctx.pool.query(
    `insert into sessions (user_id, digest, csrf_token, user_agent, expires_at, absolute_expires_at)
     values ($1,$2,$3,$4,$5,$6)`,
    [userId, digest(token), csrfToken, userAgent ?? null, expiresAt, absolute]
  );
  return { token, csrfToken, expiresAt };
}

export function setSessionCookie(reply: FastifyReply, ctx: AppContext, token: string): void {
  reply.setCookie(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: ctx.cfg.isProduction || ctx.cfg.publicOrigin.startsWith('https:') && ctx.cfg.allowedOrigins.every(o => o.startsWith('https:')),
    sameSite: 'lax',
    path: '/',
    maxAge: IDLE_HOURS * 3600
  });
}

export function clearSessionCookie(reply: FastifyReply): void {
  reply.clearCookie(SESSION_COOKIE, { path: '/' });
}

export async function revokeSession(ctx: AppContext, sessionId: string): Promise<void> {
  await ctx.pool.query('update sessions set revoked_at = now() where id = $1', [sessionId]);
}

export async function revokeAllUserSessions(ctx: AppContext, userId: string): Promise<void> {
  await ctx.pool.query('update sessions set revoked_at = now() where user_id = $1 and revoked_at is null', [userId]);
}

/** 解析并滑动续期会话；用户被停用立即失效。 */
export async function resolveSession(ctx: AppContext, token: string | undefined): Promise<AuthContext | null> {
  if (!token) return null;
  const res = await ctx.pool.query<{
    session_id: string;
    csrf_token: string;
    expires_at: Date;
    absolute_expires_at: Date;
    user_id: string;
    display_name: string;
    platform_role: 'member' | 'admin';
    tenant_key: string;
    open_id: string;
    daily_image_limit: number | null;
    disabled_at: Date | null;
  }>(
    `select s.id as session_id, s.csrf_token, s.expires_at, s.absolute_expires_at,
            u.id as user_id, u.display_name, u.platform_role, u.tenant_key, u.open_id, u.daily_image_limit, u.disabled_at
       from sessions s join users u on u.id = s.user_id
      where s.digest = $1 and s.revoked_at is null`,
    [digest(token)]
  );
  const row = res.rows[0];
  if (!row) return null;
  if (row.tenant_key === 'dev-tenant' && (!ctx.cfg.devMockAuth ||
      (ctx.cfg.localAccounts.length && !ctx.cfg.localAccounts.some(a => a.openId === row.open_id)))) return null;
  const now = ctx.now();
  if (row.disabled_at || row.expires_at <= now || row.absolute_expires_at <= now) return null;

  await ctx.pool.query(
    `update sessions set last_seen_at = now(), expires_at = least($2, absolute_expires_at) where id = $1`,
    [row.session_id, new Date(now.getTime() + IDLE_HOURS * 3600_000)]
  );

  return {
    userId: row.user_id,
    sessionId: row.session_id,
    csrfToken: row.csrf_token,
    platformRole: row.platform_role,
    displayName: row.display_name,
    tenantKey: row.tenant_key,
    openId: row.open_id,
    dailyImageLimit: row.daily_image_limit
  };
}

export function requireAuth(req: FastifyRequest): AuthContext {
  if (!req.auth) throw err.unauthorized();
  return req.auth;
}

/** 写请求检验 Origin 与 CSRF 令牌。 */
export function assertCsrf(req: FastifyRequest, ctx: AppContext): void {
  const auth = requireAuth(req);
  const header = req.headers['x-csrf-token'];
  if (typeof header !== 'string' || !safeEqual(header, auth.csrfToken)) {
    throw err.forbidden('CSRF 令牌无效，请刷新页面后重试');
  }
  assertOrigin(req, ctx);
}

export function assertOrigin(req: FastifyRequest, ctx: AppContext): void {
  const origin = req.headers.origin;
  if (origin && !ctx.cfg.allowedOrigins.includes(origin)) {
    throw err.forbidden('请求来源不被允许');
  }
}
