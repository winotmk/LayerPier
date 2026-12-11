import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { authHeaders, createTestApp, login, type TestApp, type TestSession } from './helpers.js';

let t: TestApp | null = null;
let owner: TestSession;
let editor: TestSession;
let viewer: TestSession;
let outsider: TestSession;
let projectId: string;

beforeAll(async () => {
  try {
    t = await createTestApp();
  } catch (e) {
    if ((e as Error).message === 'NO_TEST_DB') return;
    throw e;
  }
  owner = await login(t.app, 'ou_owner', '甲');
  editor = await login(t.app, 'ou_editor', '乙');
  viewer = await login(t.app, 'ou_viewer', '丙');
  outsider = await login(t.app, 'ou_outsider', '丁');
  const created = await t.app.inject({
    method: 'POST',
    url: '/api/v1/projects',
    payload: { title: '香蕉船' },
    headers: authHeaders(owner)
  });
  projectId = created.json().data.id as string;
  await t.app.inject({ method: 'PUT', url: `/api/v1/projects/${projectId}/members/${editor.userId}`, payload: { role: 'editor' }, headers: authHeaders(owner) });
  await t.app.inject({ method: 'PUT', url: `/api/v1/projects/${projectId}/members/${viewer.userId}`, payload: { role: 'viewer' }, headers: authHeaders(owner) });
});

afterAll(async () => {
  await t?.close();
});

describe('M1 项目与成员', () => {
  it('新项目默认私有：非成员看不到', async () => {
    if (!t) return;
    const res = await t.app.inject({ method: 'GET', url: `/api/v1/projects/${projectId}`, headers: authHeaders(outsider) });
    expect(res.statusCode).toBe(404);
    const list = await t.app.inject({ method: 'GET', url: '/api/v1/projects', headers: authHeaders(outsider) });
    expect(list.json().data).toHaveLength(0);
  });

  it('成员列表包含所有者与成员角色', async () => {
    if (!t) return;
    const res = await t.app.inject({ method: 'GET', url: `/api/v1/projects/${projectId}/members`, headers: authHeaders(viewer) });
    expect(res.statusCode).toBe(200);
    const members = res.json().data as Array<{ userId: string; role: string }>;
    expect(members.find((m) => m.userId === owner.userId)?.role).toBe('owner');
    expect(members.find((m) => m.userId === editor.userId)?.role).toBe('editor');
    expect(members.find((m) => m.userId === viewer.userId)?.role).toBe('viewer');
  });

  it('编辑者不能改项目设置，也不能管理成员', async () => {
    if (!t) return;
    const rename = await t.app.inject({
      method: 'PATCH',
      url: `/api/v1/projects/${projectId}`,
      payload: { title: '改名' },
      headers: authHeaders(editor)
    });
    expect(rename.statusCode).toBe(403);
    const add = await t.app.inject({
      method: 'PUT',
      url: `/api/v1/projects/${projectId}/members/${outsider.userId}`,
      payload: { role: 'editor' },
      headers: authHeaders(editor)
    });
    expect(add.statusCode).toBe(403);
  });

  it('查看者提交修改被拒绝（A02）', async () => {
    if (!t) return;
    const res = await t.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/commands`,
      payload: {
        opId: '11111111-1111-4111-8111-111111111111',
        projectId,
        baseSeq: 0,
        type: 'node.create',
        payload: { type: 'note', x: 0, y: 0 }
      },
      headers: authHeaders(viewer)
    });
    expect(res.statusCode).toBe(403);
  });

  it('非成员读取项目快照返回 404（A02）', async () => {
    if (!t) return;
    const res = await t.app.inject({ method: 'GET', url: `/api/v1/projects/${projectId}/snapshot`, headers: authHeaders(outsider) });
    expect(res.statusCode).toBe(404);
  });

  it('目录检索只返回本企业已登录成员', async () => {
    if (!t) return;
    const res = await t.app.inject({ method: 'GET', url: '/api/v1/directory?q=乙', headers: authHeaders(owner) });
    expect(res.statusCode).toBe(200);
    const items = res.json().data as Array<{ userId: string }>;
    expect(items.map((i) => i.userId)).toContain(editor.userId);
  });

  it('被撤权后立即失去访问（A02）', async () => {
    if (!t) return;
    const remove = await t.app.inject({
      method: 'DELETE',
      url: `/api/v1/projects/${projectId}/members/${viewer.userId}`,
      headers: authHeaders(owner)
    });
    expect(remove.statusCode).toBe(200);
    const res = await t.app.inject({ method: 'GET', url: `/api/v1/projects/${projectId}/snapshot`, headers: authHeaders(viewer) });
    expect(res.statusCode).toBe(404);
    // 其他项目不受影响
    const other = await t.app.inject({ method: 'POST', url: '/api/v1/projects', payload: { title: '其他项目' }, headers: authHeaders(viewer) });
    expect(other.statusCode).toBe(201);
  });

  it('删除进入回收站，所有者可在回收站看到并恢复', async () => {
    if (!t) return;
    const del = await t.app.inject({ method: 'DELETE', url: `/api/v1/projects/${projectId}`, headers: authHeaders(owner) });
    expect(del.statusCode).toBe(200);
    const trash = await t.app.inject({ method: 'GET', url: '/api/v1/projects?scope=trash', headers: authHeaders(owner) });
    expect((trash.json().data as Array<{ id: string }>).map((p) => p.id)).toContain(projectId);
    const hidden = await t.app.inject({ method: 'GET', url: `/api/v1/projects/${projectId}`, headers: authHeaders(editor) });
    expect(hidden.statusCode).toBe(404);
    const restore = await t.app.inject({ method: 'POST', url: `/api/v1/projects/${projectId}/restore`, headers: authHeaders(owner) });
    expect(restore.statusCode).toBe(200);
  });

  it('转移所有权后始终恰有一位所有者', async () => {
    if (!t) return;
    const res = await t.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/transfer`,
      payload: { newOwnerId: editor.userId },
      headers: authHeaders(owner)
    });
    expect(res.statusCode).toBe(200);
    const members = await t.app.inject({ method: 'GET', url: `/api/v1/projects/${projectId}/members`, headers: authHeaders(editor) });
    const list = members.json().data as Array<{ userId: string; role: string }>;
    expect(list.filter((m) => m.role === 'owner')).toHaveLength(1);
    expect(list.find((m) => m.userId === editor.userId)?.role).toBe('owner');
  });

  it('归档项目进入只读状态', async () => {
    if (!t) return;
    const res = await t.app.inject({
      method: 'PATCH',
      url: `/api/v1/projects/${projectId}`,
      payload: { archived: true },
      headers: authHeaders(editor)
    });
    expect(res.statusCode).toBe(200);
    const cmd = await t.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/commands`,
      payload: {
        opId: '22222222-2222-4222-8222-222222222222',
        projectId,
        baseSeq: 0,
        type: 'node.create',
        payload: { type: 'note', x: 0, y: 0 }
      },
      headers: authHeaders(editor)
    });
    expect(cmd.statusCode).toBe(409);
  });
});
