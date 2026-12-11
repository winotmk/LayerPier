import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { PROTOCOL_VERSION } from '@aiw/contracts';
import type { AppContext } from '../context.js';
import { authMissingItems } from '../config.js';
import { authorizeUrl, consumeAuthState, createAuthState, exchangeCodeForProfile, upsertUser } from '../auth/feishu.js';
import { clearSessionCookie, createSession, requireAuth, revokeSession, setSessionCookie } from '../auth/session.js';
import { newTraceId, ok, parse } from '../http.js';
import { err } from '@aiw/domain';

const DevLoginSchema = z.object({ openId: z.string().min(1).max(100), displayName: z.string().min(1).max(80).optional() }).strict();

export function registerAuthRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/api/v1/auth/status', async (req, reply) => {
    return ok(req, reply, {
      feishuConfigured: ctx.cfg.feishu.configured,
      devMockEnabled: ctx.cfg.devMockAuth,
      missing: authMissingItems(ctx.cfg),
      tenantHint: ctx.cfg.feishu.tenantKey ? `仅限企业 ${ctx.cfg.feishu.tenantKey.slice(0, 6)}*** 的成员登录` : null
    });
  });

  app.get('/api/v1/auth/feishu/start', async (req, reply) => {
    if (!ctx.cfg.feishu.configured) {
      throw err.unavailable(`飞书登录未配置，缺少：${authMissingItems(ctx.cfg).join('、')}`);
    }
    const returnPath = typeof (req.query as { return?: string }).return === 'string' ? (req.query as { return: string }).return : '/projects';
    const { state, codeChallenge } = await createAuthState(ctx, req, returnPath);
    return reply.redirect(authorizeUrl(ctx.cfg, state, codeChallenge), 302);
  });

  app.get('/api/v1/auth/feishu/callback', async (req, reply) => {
    const query = req.query as { code?: string; state?: string; error?: string };
    const traceId = newTraceId();
    const fail = (code: string, message: string) =>
      reply.redirect(`/login?error=${encodeURIComponent(code)}&message=${encodeURIComponent(message)}&traceId=${traceId}`, 302);

    if (query.error) return fail('denied', '你已取消授权，可以重新发起登录');
    if (!query.code || !query.state) return fail('missing_code', '回调缺少授权码或状态');

    try {
      const stateRow = await consumeAuthState(ctx, query.state, req);
      const profile = await exchangeCodeForProfile(ctx, query.code, stateRow.code_verifier);
      const user = await upsertUser(ctx, profile);
      if (user.disabledAt) return fail('disabled', '该账号已被停用，请联系管理员');
      const session = await createSession(ctx, user.id, String(req.headers['user-agent'] ?? ''));
      setSessionCookie(reply, ctx, session.token);
      return reply.redirect(stateRow.return_path, 302);
    } catch (e) {
      const appErr = e as { code?: string; message?: string };
      return fail(appErr.code ?? 'login_failed', appErr.message ?? '登录失败，请重试');
    }
  });

  /** 仅开发与 CI：模拟身份登录。生产模式开启该开关会直接拒绝启动。 */
  app.post('/api/v1/auth/dev/login', async (req, reply) => {
    if (!ctx.cfg.devMockAuth) throw err.notFound('未启用模拟身份');
    const body = parse(DevLoginSchema, req.body);
    const user = await upsertUser(ctx, {
      openId: body.openId,
      unionId: null,
      name: body.displayName ?? `模拟用户${body.openId.slice(-4)}`,
      avatarUrl: null,
      tenantKey: ctx.cfg.feishu.tenantKey || 'dev-tenant'
    });
    if (user.disabledAt) throw err.forbidden('该账号已被停用');
    const session = await createSession(ctx, user.id, String(req.headers['user-agent'] ?? ''));
    setSessionCookie(reply, ctx, session.token);
    return ok(req, reply, { userId: user.id, csrfToken: session.csrfToken });
  });

  app.post('/api/v1/auth/logout', async (req, reply) => {
    const auth = requireAuth(req);
    await revokeSession(ctx, auth.sessionId);
    ctx.hub.kickSession(auth.sessionId);
    clearSessionCookie(reply);
    return ok(req, reply, { ok: true });
  });

  app.get('/api/v1/me', async (req, reply) => {
    const auth = requireAuth(req);
    const res = await ctx.pool.query<any>(
      'select id, display_name, avatar_url, platform_role, tenant_key, open_id, account_tag, daily_image_limit, disabled_at from users where id = $1',
      [auth.userId]
    );
    const u = res.rows[0];
    return ok(req, reply, {
      user: {
        id: u.id,
        displayName: u.display_name,
        avatarUrl: u.avatar_url ?? null,
        platformRole: u.platform_role,
        tenantKey: u.tenant_key,
        openId: u.open_id,
        accountTag: u.account_tag,
        dailyImageLimit: u.daily_image_limit ?? null,
        disabledAt: u.disabled_at ? new Date(u.disabled_at).toISOString() : null
      },
      csrfToken: auth.csrfToken,
      protocolVersion: PROTOCOL_VERSION
    });
  });
}
