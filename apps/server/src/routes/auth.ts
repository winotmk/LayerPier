import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { PROTOCOL_VERSION, SaveFeishuSchema } from '@aiw/contracts';
import { AppError, err } from '@aiw/domain';
import type { AppContext } from '../context.js';
import { authMissingItems } from '../config.js';
import { consumeAuthState, createAuthState, exchangeCodeForProfile, FEISHU_CALLBACK, STATE_COOKIE, upsertUser } from '../auth/feishu.js';
import { assertCsrf, assertOrigin, clearSessionCookie, createSession, requireAuth, revokeSession, setSessionCookie } from '../auth/session.js';
import { digest, safeEqual } from '../crypto.js';
import { newTraceId, ok, parse } from '../http.js';
import { assertAdmin } from '../services/admin.js';
import { describeFeishu, getFeishu, saveFeishu } from '../services/feishu-settings.js';

const DevLoginSchema = z.object({
  openId: z.string().min(1).max(100), displayName: z.string().min(1).max(80).optional(),
  loginCode: z.string().trim().max(128).optional()
}).strict();

export function registerAuthRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/api/v1/admin/feishu', async (req, reply) => {
    assertAdmin(requireAuth(req));
    reply.header('cache-control', 'no-store');
    return ok(req, reply, await describeFeishu(ctx));
  });
  app.put('/api/v1/admin/feishu', async (req, reply) => {
    const auth = requireAuth(req);
    assertAdmin(auth);
    assertCsrf(req, ctx);
    return ok(req, reply, await saveFeishu(ctx, auth.userId, parse(SaveFeishuSchema, req.body)));
  });

  app.get('/api/v1/auth/status', async (req, reply) => {
    const feishu = await getFeishu(ctx);
    reply.header('cache-control', 'no-store');
    return ok(req, reply, {
      feishuConfigured: feishu.configured,
      feishuOrigin: ctx.cfg.publicOrigin,
      devMockEnabled: ctx.cfg.devMockAuth,
      localAccounts: ctx.cfg.localAccounts.map(({ openId, label }) => ({ openId, label })),
      missing: authMissingItems({ feishu }),
      tenantHint: feishu.configured ? '仅限已授权的企业成员' : null
    });
  });

  app.get('/api/v1/auth/feishu/start', async (req, reply) => {
    const feishu = await getFeishu(ctx);
    if (!feishu.configured) {
      const missing = authMissingItems({ feishu });
      throw err.unavailable(missing.length ? '飞书登录未配置，缺少：' + missing.join('、') : '飞书登录已停用');
    }
    const query = req.query as { return?: string };
    const path = typeof query.return === 'string' ? query.return : '/projects';
    reply.header('cache-control', 'no-store');
    // 先到回调所在站点，确保 localhost 和局域网入口都能收回同一枚浏览器 Cookie。
    if (req.headers.host !== new URL(ctx.cfg.publicOrigin).host) {
      return reply.redirect(ctx.cfg.publicOrigin + '/api/v1/auth/feishu/start?return=' + encodeURIComponent(path), 302);
    }
    const { url, browserNonce } = await createAuthState(ctx, feishu, path);
    reply.setCookie(STATE_COOKIE, browserNonce, {
      httpOnly: true, secure: ctx.cfg.publicOrigin.startsWith('https:'), sameSite: 'lax', path: FEISHU_CALLBACK, maxAge: 300
    });
    return reply.redirect(url, 302);
  });

  app.get(FEISHU_CALLBACK, async (req, reply) => {
    const query = req.query as { code?: string; state?: string; error?: string };
    const traceId = newTraceId();
    reply.header('cache-control', 'no-store').header('referrer-policy', 'no-referrer');
    const fail = (code: string, message: string) =>
      reply.redirect('/login?' + new URLSearchParams({ error: code, message, traceId }), 302);
    if (query.error) return fail('denied', '你已取消授权，可以重新发起登录');
    if (typeof query.code !== 'string' || !query.code || typeof query.state !== 'string' || !query.state) {
      return fail('missing_code', '回调缺少授权码或状态');
    }

    try {
      const feishu = await getFeishu(ctx);
      if (!feishu.configured) return fail('disabled', '飞书登录尚未启用');
      if (req.headers.host !== new URL(ctx.cfg.publicOrigin).host) return fail('origin', '回调地址不匹配');
      const row = await consumeAuthState(ctx, feishu, query.state, req.cookies[STATE_COOKIE]);
      reply.clearCookie(STATE_COOKIE, { path: FEISHU_CALLBACK });
      const profile = await exchangeCodeForProfile(feishu, ctx.cfg.publicOrigin, query.code, row.code_verifier);
      const user = await upsertUser(ctx, profile);
      if (user.disabledAt) return fail('disabled', '该账号已被停用，请联系管理员');
      const session = await createSession(ctx, user.id, String(req.headers['user-agent'] ?? ''));
      setSessionCookie(reply, ctx, session.token);
      return reply.redirect(row.return_path, 302);
    } catch (e) {
      return e instanceof AppError ? fail(e.code, e.message) : fail('login_failed', '登录失败，请重试');
    }
  });

  app.post('/api/v1/auth/dev/login', async (req, reply) => {
    if (!ctx.cfg.devMockAuth) throw err.notFound('未启用模拟身份');
    assertOrigin(req, ctx);
    const body = parse(DevLoginSchema, req.body);
    const accounts = ctx.cfg.localAccounts;
    const account = accounts.find(a => a.openId === body.openId);
    if (accounts.length && (!account || !body.loginCode || !safeEqual(account.codeHash, digest(body.loginCode)))) {
      throw err.forbidden('模拟账号或登录码不正确');
    }
    // 固定开发身份命名空间。保留原有 dev-user 的唯一键，不能借 openId 冒充飞书账号。
    const user = await upsertUser(ctx, {
      openId: body.openId, appId: 'app', tenantKey: 'dev-tenant', avatarUrl: null,
      name: account?.label ?? body.displayName ?? `模拟用户${body.openId.slice(-4)}`
    });
    if (user.disabledAt) throw err.forbidden('该账号已被停用');
    const session = await createSession(ctx, user.id, String(req.headers['user-agent'] ?? ''));
    setSessionCookie(reply, ctx, session.token);
    return ok(req, reply, { userId: user.id, csrfToken: session.csrfToken });
  });

  app.post('/api/v1/auth/logout', async (req, reply) => {
    const auth = requireAuth(req);
    assertOrigin(req, ctx);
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
