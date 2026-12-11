import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import sharp from 'sharp';
import { MockUpstream } from '@aiw/testkit';
import { authHeaders, createTestApp, login, multipartBody, type TestApp, type TestSession } from './helpers.js';
import { runRetention } from '../../apps/server/src/services/retention.js';

let t: TestApp | null = null;
let admin: TestSession;
let member: TestSession;
const upstream = new MockUpstream();
let upstreamUrl = '';

beforeAll(async () => {
  try {
    t = await createTestApp();
  } catch (e) {
    if ((e as Error).message === 'NO_TEST_DB') return;
    throw e;
  }
  upstreamUrl = await upstream.start();
  admin = await login(t.app, 'ou_ops_admin', '运维管理员');
  member = await login(t.app, 'ou_ops_member', '成员');
  await t.ctx.pool.query("update users set platform_role = 'admin' where id = $1", [admin.userId]);
});

afterAll(async () => {
  await upstream.stop();
  await t?.close();
});

describe('M6 运维与保留期', () => {
  let channelId = '';

  it('修改渠道限额不再报错', async () => {
    if (!t) return;
    const created = await t.app.inject({
      method: 'POST',
      url: '/api/v1/admin/channels',
      payload: { name: '运维渠道', protocol: 'mock', baseUrl: upstreamUrl },
      headers: authHeaders(admin)
    });
    channelId = created.json().data.id as string;

    const patch = await t.app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/channels/${channelId}`,
      payload: { limits: { concurrency: 3, requestsPerMinute: 90, timeoutMs: 60000 } },
      headers: authHeaders(admin)
    });
    expect(patch.statusCode).toBe(200);
    expect(patch.json().data.limits.concurrency).toBe(3);
  });

  it('协议支持时可读取候选模型列表', async () => {
    if (!t) return;
    const res = await t.app.inject({ method: 'GET', url: `/api/v1/admin/channels/${channelId}/models`, headers: authHeaders(admin) });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toContain('mock-image-1');
  });

  it('可按用户查询单个成员', async () => {
    if (!t) return;
    const project = await t.app.inject({ method: 'POST', url: '/api/v1/projects', payload: { title: '成员查询' }, headers: authHeaders(admin) });
    const projectId = project.json().data.id as string;
    await t.app.inject({ method: 'PUT', url: `/api/v1/projects/${projectId}/members/${member.userId}`, payload: { role: 'viewer' }, headers: authHeaders(admin) });

    const ok = await t.app.inject({ method: 'GET', url: `/api/v1/projects/${projectId}/members/${member.userId}`, headers: authHeaders(admin) });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().data.role).toBe('viewer');

    const missing = await t.app.inject({
      method: 'GET',
      url: `/api/v1/projects/${projectId}/members/00000000-0000-4000-8000-000000000000`,
      headers: authHeaders(admin)
    });
    expect(missing.statusCode).toBe(404);
  });

  it('保留期清理：事件与回执 30 天、审计 180 天、回收站 30 天', async () => {
    if (!t) return;
    const project = await t.app.inject({ method: 'POST', url: '/api/v1/projects', payload: { title: '回收站项目' }, headers: authHeaders(admin) });
    const projectId = project.json().data.id as string;

    const png = await sharp({ create: { width: 32, height: 32, channels: 3, background: { r: 5, g: 5, b: 5 } } }).png().toBuffer();
    const { body, headers } = multipartBody('file', 'a.png', 'image/png', png);
    const up = await t.app.inject({ method: 'POST', url: `/api/v1/projects/${projectId}/files`, payload: body, headers: authHeaders(admin, headers) });
    expect(up.statusCode).toBe(201);

    await t.app.inject({ method: 'DELETE', url: `/api/v1/projects/${projectId}`, headers: authHeaders(admin) });
    await t.ctx.pool.query("update projects set deleted_at = now() - interval '31 days' where id = $1", [projectId]);

    await t.ctx.pool.query(
      `insert into project_events (project_id, seq, kind, payload, created_at) values ($1, 9999, 'node.created', '{}'::jsonb, now() - interval '40 days')`,
      [projectId]
    );
    await t.ctx.pool.query(
      `insert into audit_logs (actor_id, action, resource_type, created_at) values ($1, 'old', 'test', now() - interval '200 days')`,
      [admin.userId]
    );

    const result = await runRetention(t.ctx);
    expect(result.projects).toBeGreaterThanOrEqual(1);
    expect(result.files).toBeGreaterThanOrEqual(1);
    expect(result.events).toBeGreaterThanOrEqual(1);
    expect(result.audit).toBeGreaterThanOrEqual(1);

    const gone = await t.ctx.pool.query('select count(*)::int as c from projects where id = $1', [projectId]);
    expect(Number(gone.rows[0].c)).toBe(0);
  });

  it('保留期内的事件不会被清理', async () => {
    if (!t) return;
    const project = await t.app.inject({ method: 'POST', url: '/api/v1/projects', payload: { title: '保留项目' }, headers: authHeaders(admin) });
    const projectId = project.json().data.id as string;
    await t.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/commands`,
      payload: { opId: crypto.randomUUID(), projectId, baseSeq: 0, type: 'node.create', payload: { type: 'note', x: 0, y: 0 } },
      headers: authHeaders(admin)
    });
    const before = await t.ctx.pool.query('select count(*)::int as c from project_events where project_id = $1', [projectId]);
    await runRetention(t.ctx);
    const after = await t.ctx.pool.query('select count(*)::int as c from project_events where project_id = $1', [projectId]);
    expect(Number(after.rows[0].c)).toBe(Number(before.rows[0].c));
  });
});
