import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MockUpstream } from '@aiw/testkit';
import { authHeaders, createTestApp, login, type TestApp, type TestSession } from './helpers.js';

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
  admin = await login(t.app, 'ou_admin', '管理员');
  member = await login(t.app, 'ou_member', '普通成员');
  await t.ctx.pool.query("update users set platform_role = 'admin' where id = $1", [admin.userId]);
});

afterAll(async () => {
  await upstream.stop();
  await t?.close();
});

const caps = {
  textToImage: true,
  imageToImage: true,
  maxReferenceImages: 2,
  allowedFormats: ['png', 'jpeg', 'webp'],
  sizes: [{ id: '512x512', label: '小图', width: 512, height: 512, ratio: '1:1' }],
  quality: [],
  maxOutputs: 2,
  supportsSeed: true,
  supportsNegativePrompt: true,
  supportsTransparentBackground: true,
  requiresExactSize: false,
  fitPolicy: 'scale'
};

describe('M5 管理后台', () => {
  let channelId = '';
  let modelId = '';

  it('测试用户从前端一次配置并发布模型，轮换密钥保留修订，地址更换必须重新输入密钥', async () => {
    if (!t) return;
    const app = t.app;
    const url = '/api/v1/settings/models';
    const read = () => app.inject({ method: 'GET', url, headers: authHeaders(member) });
    const save = (payload: Record<string, unknown>) => app.inject({ method: 'PUT', url, payload, headers: authHeaders(member) });
    const form = {
      id: crypto.randomUUID(), protocol: 'openai-images', externalId: 'test-image',
      alias: '测试模型', baseUrl: 'https://localhost/v1'
    };
    expect((await save(form)).statusCode).toBe(422);
    const created = await save({ ...form, secret: 'studio-first-secret' });
    expect(created.statusCode).toBe(200);
    const settings = await read();
    expect(settings.body).not.toContain('studio-first-secret');
    const model = settings.json().data.models.find((item: { id: string }) => item.id === form.id);
    expect(model).toMatchObject({ alias: form.alias, secretConfigured: true, capabilities: { imageToImage: true } });
    const edit = { ...form, channelRevision: model.channelRevision, revisionId: model.revisionId };
    expect((await save({ ...edit, secret: 'studio-second-secret' })).statusCode).toBe(200);
    expect((await save({ ...edit, baseUrl: 'https://localhost/v2' })).statusCode).toBe(422);
    const updated = await read();
    expect(updated.body).not.toContain('studio-second-secret');
    expect(updated.json().data.models.find((item: { id: string }) => item.id === form.id))
      .toMatchObject({ revisionId: model.revisionId, baseUrl: form.baseUrl, secretConfigured: true });
    expect((await save({ ...edit, externalId: 'test-image-next' })).statusCode).toBe(200);
    expect((await save(edit)).statusCode).toBe(409);
  });

  it('普通成员不能访问管理后台', async () => {
    if (!t) return;
    const res = await t.app.inject({ method: 'GET', url: '/api/v1/admin/channels', headers: authHeaders(member) });
    expect(res.statusCode).toBe(403);
  });

  it('管理员新建渠道、写入密钥并做不计费检查', async () => {
    if (!t) return;
    const created = await t.app.inject({
      method: 'POST',
      url: '/api/v1/admin/channels',
      payload: { name: '模拟渠道', protocol: 'mock', baseUrl: upstreamUrl },
      headers: authHeaders(admin)
    });
    expect(created.statusCode).toBe(201);
    channelId = created.json().data.id as string;
    expect(created.json().data.secretConfigured).toBe(false);

    const secret = await t.app.inject({
      method: 'POST',
      url: `/api/v1/admin/channels/${channelId}/secret`,
      payload: { secret: 'super-secret-value' },
      headers: authHeaders(admin)
    });
    expect(secret.statusCode).toBe(200);
    expect(secret.body).not.toContain('super-secret-value');

    const check = await t.app.inject({ method: 'POST', url: `/api/v1/admin/channels/${channelId}/check`, headers: authHeaders(admin) });
    expect(check.statusCode).toBe(200);
    expect(check.json().data.ok).toBe(true);

    const list = await t.app.inject({ method: 'GET', url: '/api/v1/admin/channels', headers: authHeaders(admin) });
    expect(list.body).not.toContain('super-secret-value');
    const ch = (list.json().data as Array<{ id: string; secretConfigured: boolean; lastCheckOk: boolean }>).find((c) => c.id === channelId)!;
    expect(ch.secretConfigured).toBe(true);
    expect(ch.lastCheckOk).toBe(true);
  });

  it('能力超出适配器范围时被拒绝', async () => {
    if (!t) return;
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/v1/admin/models',
      payload: {
        channelId,
        alias: '越界模型',
        externalId: 'mock-image-1',
        capabilities: { ...caps, maxOutputs: 4, supportsSeed: true, sizes: [{ id: '4096x4096', label: '超大', width: 4096, height: 4096 }] }
      },
      headers: authHeaders(admin)
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().message).toContain('尺寸');
  });

  it('新建模型在发布前不出现在用户目录', async () => {
    if (!t) return;
    const created = await t.app.inject({
      method: 'POST',
      url: '/api/v1/admin/models',
      payload: { channelId, alias: '第二个模型', externalId: 'mock-image-2', capabilities: caps },
      headers: authHeaders(admin)
    });
    if (created.statusCode !== 201) throw new Error(`创建模型失败：${created.body}`);
    modelId = created.json().data.id as string;

    const before = await t.app.inject({ method: 'GET', url: '/api/v1/catalog', headers: authHeaders(member) });
    expect((before.json().data.models as Array<{ id: string }>).map((m) => m.id)).not.toContain(modelId);

    const publish = await t.app.inject({ method: 'POST', url: `/api/v1/admin/models/${modelId}/publish`, headers: authHeaders(admin) });
    expect(publish.statusCode).toBe(200);

    const after = await t.app.inject({ method: 'GET', url: '/api/v1/catalog', headers: authHeaders(member) });
    const model = (after.json().data.models as Array<{ id: string; alias: string }>).find((m) => m.id === modelId);
    expect(model?.alias).toBe('第二个模型');
    expect(after.body).not.toContain('super-secret-value');
  });

  it('修改模型生成新修订，发布后目录更新；停用后从新建列表移除', async () => {
    if (!t) return;
    const patch = await t.app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/models/${modelId}`,
      payload: { alias: '第二个模型（改）', capabilities: { ...caps, maxOutputs: 1 } },
      headers: authHeaders(admin)
    });
    expect(patch.statusCode).toBe(200);

    // 未发布前线上仍是旧修订
    const mid = await t.app.inject({ method: 'GET', url: '/api/v1/catalog', headers: authHeaders(member) });
    const model = (mid.json().data.models as Array<{ id: string; alias: string; capabilities: { maxOutputs: number } }>).find((m) => m.id === modelId)!;
    expect(model.alias).toBe('第二个模型');
    expect(model.capabilities.maxOutputs).toBe(2);

    await t.app.inject({ method: 'POST', url: `/api/v1/admin/models/${modelId}/publish`, headers: authHeaders(admin) });
    const after = await t.app.inject({ method: 'GET', url: '/api/v1/catalog', headers: authHeaders(member) });
    const updated = (after.json().data.models as Array<{ id: string; alias: string; capabilities: { maxOutputs: number } }>).find((m) => m.id === modelId)!;
    expect(updated.alias).toBe('第二个模型（改）');
    expect(updated.capabilities.maxOutputs).toBe(1);

    await t.app.inject({ method: 'PATCH', url: `/api/v1/admin/models/${modelId}`, payload: { enabled: false }, headers: authHeaders(admin) });
    const off = await t.app.inject({ method: 'GET', url: '/api/v1/catalog', headers: authHeaders(member) });
    expect((off.json().data.models as Array<{ id: string }>).map((m) => m.id)).not.toContain(modelId);

    // 历史仍可查看，模型记录未被硬删
    const adminList = await t.app.inject({ method: 'GET', url: '/api/v1/admin/models', headers: authHeaders(admin) });
    expect((adminList.json().data as Array<{ id: string }>).map((m) => m.id)).toContain(modelId);
    await t.app.inject({ method: 'PATCH', url: `/api/v1/admin/models/${modelId}`, payload: { enabled: true }, headers: authHeaders(admin) });
  });

  it('切换地址生成新修订并清空旧密钥', async () => {
    if (!t) return;
    const res = await t.app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/channels/${channelId}`,
      payload: { baseUrl: `${upstreamUrl}/v2` },
      headers: authHeaders(admin)
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.secretConfigured).toBe(false);
    expect(res.json().data.revision).toBe(2);

    await t.app.inject({
      method: 'POST',
      url: `/api/v1/admin/channels/${channelId}/secret`,
      payload: { secret: 'rotated-secret' },
      headers: authHeaders(admin)
    });
    await t.app.inject({ method: 'PATCH', url: `/api/v1/admin/channels/${channelId}`, payload: { baseUrl: upstreamUrl }, headers: authHeaders(admin) });
    await t.app.inject({
      method: 'POST',
      url: `/api/v1/admin/channels/${channelId}/secret`,
      payload: { secret: 'super-secret-value' },
      headers: authHeaders(admin)
    });
  });

  it('模型测试区分不计费检查与付费试生成', async () => {
    if (!t) return;
    const free = await t.app.inject({
      method: 'POST',
      url: `/api/v1/admin/models/${modelId}/test`,
      payload: { prompt: '测试提示词', paidConfirmed: false },
      headers: authHeaders(admin)
    });
    expect(free.statusCode).toBe(200);
    expect(free.json().data.paid).toBe(false);
    expect(upstream.getCalls()).toHaveLength(0);

    const paid = await t.app.inject({
      method: 'POST',
      url: `/api/v1/admin/models/${modelId}/test`,
      payload: { prompt: '测试提示词', paidConfirmed: true },
      headers: authHeaders(admin)
    });
    expect(paid.statusCode).toBe(200);
    expect(paid.json().data.paid).toBe(true);
    expect(paid.json().data.ok).toBe(true);
    expect(upstream.getCalls()).toHaveLength(1);

    const runs = await t.ctx.pool.query('select paid, ok from model_test_runs order by created_at');
    expect(runs.rows.map((r) => [r.paid, r.ok])).toEqual([
      [false, true],
      [true, true]
    ]);
  });

  it('停用成员立即撤销登录，且不能停用最后一个管理员', async () => {
    if (!t) return;
    const res = await t.app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/users/${member.userId}`,
      payload: { disabled: true },
      headers: authHeaders(admin)
    });
    expect(res.statusCode).toBe(200);
    const after = await t.app.inject({ method: 'GET', url: '/api/v1/me', headers: authHeaders(member) });
    expect(after.statusCode).toBe(401);

    const lastAdmin = await t.app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/users/${admin.userId}`,
      payload: { disabled: true },
      headers: authHeaders(admin)
    });
    expect(lastAdmin.statusCode).toBe(422);
    expect(lastAdmin.json().message).toContain('管理员');
  });

  it('用量、审计与运维摘要可读且不含密钥', async () => {
    if (!t) return;
    const usage = await t.app.inject({ method: 'GET', url: '/api/v1/admin/usage', headers: authHeaders(admin) });
    expect(usage.statusCode).toBe(200);
    const audit = await t.app.inject({ method: 'GET', url: '/api/v1/admin/audit', headers: authHeaders(admin) });
    expect(audit.statusCode).toBe(200);
    const actions = (audit.json().data as Array<{ action: string }>).map((a) => a.action);
    expect(actions).toContain('channel.create');
    expect(actions).toContain('model.publish');
    expect(audit.body).not.toContain('super-secret-value');

    const health = await t.app.inject({ method: 'GET', url: '/api/v1/admin/health', headers: authHeaders(admin) });
    expect(health.statusCode).toBe(200);
    const h = health.json().data as { appVersion: string; migrationVersion: string; diskWarning: string };
    expect(h.migrationVersion).toBeTruthy();
    expect(['ok', 'low', 'critical']).toContain(h.diskWarning);
  });

  it('管理员处理未知结果任务必须写明依据', async () => {
    if (!t) return;
    const project = await t.app.inject({ method: 'POST', url: '/api/v1/projects', payload: { title: '未知任务' }, headers: authHeaders(admin) });
    const projectId = project.json().data.id as string;
    const node = await t.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/commands`,
      payload: { opId: crypto.randomUUID(), projectId, baseSeq: 0, type: 'node.create', payload: { type: 'generate', x: 0, y: 0 } },
      headers: authHeaders(admin)
    });
    const nodeId = node.json().data.changes[0].node.id as string;

    const job = await t.ctx.pool.query<{ id: string }>(
      `insert into jobs (project_id, node_id, user_id, request_id, status, snapshot, requested_count, usage_source)
       values ($1,$2,$3,$4,'unknown','{}'::jsonb,1,'unknown') returning id`,
      [projectId, nodeId, admin.userId, crypto.randomUUID()]
    );
    const jobId = job.rows[0]!.id;

    const bad = await t.app.inject({
      method: 'POST',
      url: `/api/v1/admin/jobs/${jobId}/resolve`,
      payload: { action: 'abandon', reason: '' },
      headers: authHeaders(admin)
    });
    expect(bad.statusCode).toBe(422);

    const ok = await t.app.inject({
      method: 'POST',
      url: `/api/v1/admin/jobs/${jobId}/resolve`,
      payload: { action: 'abandon', reason: '供应商确认未扣费，人工放弃' },
      headers: authHeaders(admin)
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().data.status).toBe('abandoned');

    const audit = await t.app.inject({ method: 'GET', url: '/api/v1/admin/audit', headers: authHeaders(admin) });
    expect((audit.json().data as Array<{ action: string }>).map((a) => a.action)).toContain('job.resolve');
  });
});
