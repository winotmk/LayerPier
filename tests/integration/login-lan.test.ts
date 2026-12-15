import { createHash } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { authHeaders, createTestApp, login, readDbUrl, type TestApp, type TestSession } from './helpers.js';

const site = 'http://192.168.1.9:5173';
const host = new URL(site).host;
const callback = '/api/v1/auth/feishu/callback';
const config = { appId: 'cli_fixture', appSecret: 'secret-for-test-only', tenantKey: 'tenant-fixture', enabled: true };
let t: TestApp;
let owner: TestSession;
let visitor: TestSession;
const sha = (x: string) => createHash('sha256').update(x).digest('hex');
const session = (openId: string, loginCode: string, origin = site) => t.app.inject({
  method: 'POST', url: '/api/v1/auth/dev/login', headers: { origin }, payload: { openId, loginCode }
});
const save = (body: object, who = owner) => t.app.inject({
  method: 'PUT', url: '/api/v1/admin/feishu', headers: authHeaders(who, { origin: site }), payload: body
});
const read = () => t.app.inject({ method: 'GET', url: '/api/v1/admin/feishu', headers: authHeaders(owner) });
const start = async (path = '/projects') => {
  const res = await t.app.inject({ url: '/api/v1/auth/feishu/start?return=' + encodeURIComponent(path), headers: { host } });
  expect(res.statusCode).toBe(302);
  const url = new URL(String(res.headers.location));
  const cookie = String(res.headers['set-cookie']).split(';')[0]!;
  return { url, cookie, state: url.searchParams.get('state')! };
};
const finish = (state: string, cookie: string) => t.app.inject({
  url: callback + '?code=fixture-code&state=' + state, headers: { cookie, host }
});
const ok = (data: object) => Response.json({ code: 0, ...data });
const fakeUser = (tenant?: string) => ok({ data: { name: '飞书成员', open_id: 'dev-user', tenant_key: tenant } });

describe.skipIf(!(await readDbUrl()))('局域网本地账号与飞书 OAuth v3', () => {
  beforeAll(async () => {
    t = await createTestApp();
    owner = await login(t.app, 'dev-user');
    visitor = await login(t.app, 'dev-2');
    await t.ctx.pool.query("update users set platform_role='admin' where id=$1", [owner.userId]);
    t.cfg.allowedOrigins.push(site);
    t.cfg.publicOrigin = site;
    t.cfg.localAccounts = [
      { openId: 'dev-user', label: '本机', codeHash: sha('abc123') },
      { openId: 'dev-2', label: '访客', codeHash: sha('other') }
    ];
  });
  afterEach(() => vi.unstubAllGlobals());
  afterAll(async () => t?.close());

  it('仅允许配置的账号与来源，不能伪造身份或修改共享设置', async () => {
    expect((await session('dev-user', 'wrong')).statusCode).toBe(403);
    expect((await session('ou_random', 'abc123')).statusCode).toBe(403);
    expect((await session('dev-user', 'abc123', 'https://other.invalid')).statusCode).toBe(403);
    expect((await save(config, visitor)).statusCode).toBe(403);
    const status = await t.app.inject({ url: '/api/v1/auth/status' });
    expect(status.body).not.toContain(sha('abc123'));
    expect(status.json().data.localAccounts).toHaveLength(2);
    const models = await t.app.inject({ url: '/api/v1/settings/models', headers: authHeaders(visitor) });
    expect(models.json().data.canConfigure).toBe(false);
  });

  it('持久化加密凭证，重建服务后依然可用，凭证校验失败保留旧设置', async () => {
    const upstream = vi.fn().mockResolvedValueOnce(ok({ app_access_token: 'app-only' }))
      .mockResolvedValueOnce(Response.json({ code: 10013, msg: config.appSecret }));
    vi.stubGlobal('fetch', upstream);
    const saved = await save(config);
    expect(saved.statusCode).toBe(200);
    expect(upstream.mock.calls[0]?.[0]).toBe('https://open.feishu.cn/open-apis/auth/v3/app_access_token/internal');
    expect(saved.body).not.toContain(config.appSecret);
    expect(saved.json().data.callbackUrl).toBe(site + callback);
    const db = await t.ctx.pool.query("select value from system_state where key='login.feishu'");
    expect(JSON.stringify(db.rows)).not.toContain(config.appSecret);
    expect(db.rows[0].value.ciphertext).toBeTruthy();
    const second = await createTestApp({ resetDb: false });
    try {
      const res = await second.app.inject({ url: '/api/v1/admin/feishu', headers: authHeaders(owner) });
      expect(res.json().data).toMatchObject({ enabled: true, source: 'database', secretConfigured: true });
    } finally { await second.close(); }
    const failed = await save({ ...config, appId: 'cli_changed' });
    expect(failed.statusCode).toBe(422);
    expect(failed.body).not.toContain(config.appSecret);
    expect((await read()).json().data.appId).toBe(config.appId);
  });

  it('授权码、浏览器绑定、PKCE、同名身份隔离和单次回调', async () => {
    const redirect = await t.app.inject({ url: '/api/v1/auth/feishu/start', headers: { host: 'localhost:8080' } });
    expect(redirect.headers.location).toContain(site + '/api/v1/auth/feishu/start');
    const { url, cookie, state } = await start('//example.org');
    expect(url.origin + url.pathname).toBe('https://accounts.feishu.cn/open-apis/authen/v1/authorize');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: config.appId, redirect_uri: site + callback, response_type: 'code', code_challenge_method: 'S256'
    });
    const upstream = vi.fn().mockResolvedValueOnce(ok({ access_token: 'user-only' }))
      .mockResolvedValueOnce(fakeUser(config.tenantKey));
    vi.stubGlobal('fetch', upstream);
    expect((await finish(state, 'aiw_feishu_state=other')).headers.location).toContain('/login?error=');
    expect(upstream).not.toHaveBeenCalled();
    const res = await finish(state, cookie);
    expect(res.headers.location).toBe('/projects');
    expect(upstream.mock.calls[0]?.[0]).toBe('https://accounts.feishu.cn/oauth/v3/token');
    const body = upstream.mock.calls[0]?.[1].body as URLSearchParams;
    expect(Object.fromEntries(body)).toMatchObject({
      client_id: config.appId, client_secret: config.appSecret, code: 'fixture-code',
      grant_type: 'authorization_code', redirect_uri: site + callback
    });
    expect(createHash('sha256').update(body.get('code_verifier')!).digest('base64url')).toBe(url.searchParams.get('code_challenge'));
    expect(upstream.mock.calls[1]?.[1].headers.authorization).toBe('Bearer user-only');
    const token = res.cookies.find(c => c.name === 'aiw_session')!.value;
    const me = await t.app.inject({ url: '/api/v1/me', headers: { cookie: 'aiw_session=' + token } });
    expect(me.json().data.user).toMatchObject({ tenantKey: config.tenantKey, platformRole: 'member' });
    expect(me.json().data.user.id).not.toBe(owner.userId);
    expect((await finish(state, cookie)).headers.location).toContain('/login?error=');
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it.each(['wrong-tenant', undefined])('拒绝不匹配或缺失的企业标识 %s', async tenant => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(ok({ access_token: 'user-only' })).mockResolvedValueOnce(fakeUser(tenant)));
    const { cookie, state } = await start();
    const res = await finish(state, cookie);
    expect(res.headers.location).toContain('/login?error=');
    expect(res.cookies.some(c => c.name === 'aiw_session')).toBe(false);
  });

  it('两个设备在飞书启用时仍访问原画布，个人默认模型隔离，暂停登录不清除密钥', async () => {
    const second = await session('dev-user', 'abc123');
    expect(second.json().data.userId).toBe(owner.userId);
    const headers = { cookie: String(second.headers['set-cookie']).split(';')[0]!, origin: site, 'x-csrf-token': second.json().data.csrfToken };
    const project = await t.app.inject({ method: 'POST', url: '/api/v1/projects', headers: authHeaders(owner), payload: { title: '跨设备' } });
    const snapshot = '/api/v1/projects/' + project.json().data.id + '/snapshot';
    expect((await t.app.inject({ url: snapshot, headers })).statusCode).toBe(200);
    expect((await t.app.inject({ url: snapshot, headers: authHeaders(visitor) })).statusCode).toBe(404);
    const id = crypto.randomUUID();
    const model = await t.app.inject({ method: 'PUT', url: '/api/v1/settings/models', headers,
      payload: { id, protocol: 'gemini', externalId: 'fixture', alias: '示例', baseUrl: 'https://localhost/v1', secret: 'mock' } });
    expect(model.statusCode).toBe(200);
    const pref = await t.app.inject({ method: 'PUT', url: '/api/v1/settings/models/default', headers, payload: { id } });
    expect(pref.statusCode).toBe(200);
    const catalog = async (s: TestSession) => (await t.app.inject({ url: '/api/v1/catalog', headers: authHeaders(s) })).json().data;
    expect((await catalog(owner)).defaultModelId).toBe(id);
    expect((await catalog(visitor)).defaultModelId).toBeNull();
    expect((await save({ appId: config.appId, tenantKey: config.tenantKey, enabled: false })).json().data)
      .toMatchObject({ enabled: false, secretConfigured: true });
    expect((await session('dev-user', 'abc123')).json().data.userId).toBe(owner.userId);
  });
});
