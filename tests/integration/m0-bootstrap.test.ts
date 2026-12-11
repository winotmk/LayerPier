import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, login, authHeaders, type TestApp } from './helpers.js';

let t: TestApp | null = null;

beforeAll(async () => {
  try {
    t = await createTestApp();
  } catch (e) {
    if ((e as Error).message === 'NO_TEST_DB') {
      console.warn('跳过 M0 集成测试：没有可用的测试数据库');
      return;
    }
    throw e;
  }
});

afterAll(async () => {
  await t?.close();
});

describe('M0 启动与健康检查', () => {
  it('就绪检查覆盖数据库、迁移与图片卷', async () => {
    if (!t) return;
    const res = await t.app.inject({ method: 'GET', url: '/health/ready' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { data: { ok: boolean; checks: Record<string, { ok: boolean }> } };
    expect(body.data.ok).toBe(true);
    expect(body.data.checks.database?.ok).toBe(true);
    expect(body.data.checks.migrations?.ok).toBe(true);
    expect(body.data.checks.storage?.ok).toBe(true);
  });

  it('存活检查不依赖数据库', async () => {
    if (!t) return;
    const res = await t.app.inject({ method: 'GET', url: '/health/live' });
    expect(res.statusCode).toBe(200);
  });

  it('迁移可从空库重放且表齐全', async () => {
    if (!t) return;
    const res = await t.ctx.pool.query<{ table_name: string }>(
      "select table_name from information_schema.tables where table_schema = 'public'"
    );
    const names = res.rows.map((r) => r.table_name);
    for (const table of [
      'users',
      'sessions',
      'oauth_states',
      'projects',
      'project_members',
      'user_project_prefs',
      'nodes',
      'edges',
      'node_leases',
      'files',
      'versions',
      'version_inputs',
      'channels',
      'channel_revisions',
      'secrets',
      'models',
      'model_revisions',
      'jobs',
      'job_inputs',
      'quota_daily',
      'usage_ledger',
      'project_events',
      'command_receipts',
      'audit_logs',
      'worker_heartbeats',
      'system_state'
    ]) {
      expect(names).toContain(table);
    }
  });

  it('构建后的前端由 API 同源提供（存在 dist 时）', async () => {
    if (!t) return;
    const dist = join(process.cwd(), 'apps', 'web', 'dist', 'index.html');
    if (!existsSync(dist)) return;
    const res = await t.app.inject({ method: 'GET', url: '/' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('<div id="root"');

    // 单页应用路由回退
    const spa = await t.app.inject({ method: 'GET', url: '/p/some-project' });
    expect(spa.statusCode).toBe(200);
    expect(spa.body).toContain('<div id="root"');
  });

  it('未登录访问受保护接口返回 401', async () => {
    if (!t) return;
    const res = await t.app.inject({ method: 'GET', url: '/api/v1/projects' });
    expect(res.statusCode).toBe(401);
    expect(res.json().code).toBe('UNAUTHORIZED');
  });

  it('登录状态接口报告部署检查项', async () => {
    if (!t) return;
    const res = await t.app.inject({ method: 'GET', url: '/api/v1/auth/status' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { data: { feishuConfigured: boolean; devMockEnabled: boolean; missing: string[] } };
    expect(body.data.feishuConfigured).toBe(false);
    expect(body.data.devMockEnabled).toBe(true);
    expect(body.data.missing).toContain('FEISHU_APP_ID');
  });

  it('未配置飞书时拒绝发起授权并说明缺失项', async () => {
    if (!t) return;
    const res = await t.app.inject({ method: 'GET', url: '/api/v1/auth/feishu/start' });
    expect(res.statusCode).toBe(503);
    expect(res.json().message).toContain('FEISHU_APP_ID');
  });

  it('回调缺少参数时回到登录页并带错误说明', async () => {
    if (!t) return;
    const res = await t.app.inject({ method: 'GET', url: '/api/v1/auth/feishu/callback?code=abc' });
    expect(res.statusCode).toBe(302);
    expect(String(res.headers.location)).toContain('/login?error=');
  });

  it('写请求缺少 CSRF 令牌被拒绝', async () => {
    if (!t) return;
    const s = await login(t.app, 'ou_csrf');
    const res = await t.app.inject({ method: 'POST', url: '/api/v1/projects', payload: { title: 'x' }, headers: { cookie: s.cookie } });
    expect(res.statusCode).toBe(403);
  });

  it('模拟登录后可以访问自己的身份信息', async () => {
    if (!t) return;
    const s = await login(t.app, 'ou_me', '我');
    const res = await t.app.inject({ method: 'GET', url: '/api/v1/me', headers: authHeaders(s) });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { data: { user: { openId: string }; csrfToken: string } };
    expect(body.data.user.openId).toBe('ou_me');
    expect(body.data.csrfToken).toBe(s.csrfToken);
  });

  it('退出后会话立即失效', async () => {
    if (!t) return;
    const s = await login(t.app, 'ou_logout');
    const out = await t.app.inject({ method: 'POST', url: '/api/v1/auth/logout', headers: authHeaders(s) });
    expect(out.statusCode).toBe(200);
    const after = await t.app.inject({ method: 'GET', url: '/api/v1/me', headers: { cookie: s.cookie } });
    expect(after.statusCode).toBe(401);
  });
});
