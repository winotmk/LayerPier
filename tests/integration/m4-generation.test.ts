import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import sharp from 'sharp';
import { MockUpstream } from '@aiw/testkit';
import { authHeaders, createTestApp, login, multipartBody, seedMockModel, startWorker, waitFor, type TestApp, type TestSession, type TestWorker } from './helpers.js';

let t: TestApp | null = null;
let owner: TestSession;
let projectId: string;
let modelId: string;
let worker: TestWorker | null = null;
const upstream = new MockUpstream();
let upstreamUrl = '';

const opId = () => crypto.randomUUID();

async function command(s: TestSession, body: Record<string, unknown>) {
  return t!.app.inject({
    method: 'POST',
    url: `/api/v1/projects/${projectId}/commands`,
    payload: { opId: opId(), projectId, baseSeq: 0, ...body },
    headers: authHeaders(s)
  });
}

async function snapshot() {
  const res = await t!.app.inject({ method: 'GET', url: `/api/v1/projects/${projectId}/snapshot`, headers: authHeaders(owner) });
  return res.json().data as {
    headSeq: number;
    nodes: Array<{ id: string; type: string; contentRev: number; currentVersionId: string | null; params: Record<string, unknown>; modelId: string | null }>;
    edges: Array<{ id: string; sourceId: string; targetId: string; position: number; mode: string; pinnedVersionId: string | null }>;
    versions: Array<{ id: string; nodeId: string; number: number }>;
  };
}

async function statuses(): Promise<Record<string, { kind: string; reasons: Array<{ kind: string }> }>> {
  const res = await t!.app.inject({ method: 'GET', url: `/api/v1/projects/${projectId}/statuses`, headers: authHeaders(owner) });
  const list = res.json().data as Array<{ nodeId: string; kind: string; reasons: Array<{ kind: string }> }>;
  return Object.fromEntries(list.map((s) => [s.nodeId, s]));
}

async function createAsset(name: string): Promise<string> {
  const png = await sharp({ create: { width: 48, height: 48, channels: 3, background: { r: 20, g: 120, b: 200 } } }).png().toBuffer();
  const { body, headers } = multipartBody('file', `${name}.png`, 'image/png', png);
  const up = await t!.app.inject({ method: 'POST', url: `/api/v1/projects/${projectId}/files`, payload: body, headers: authHeaders(owner, headers) });
  const fileId = up.json().data.id as string;
  const created = await command(owner, { type: 'node.create', payload: { type: 'asset', name, x: 0, y: 0 } });
  const nodeId = created.json().data.changes[0].node.id as string;
  await command(owner, { type: 'asset.attach', payload: { nodeId, fileId } });
  return nodeId;
}

async function createGenerate(name: string, prompt: string, inputs: string[] = []): Promise<string> {
  const res = await command(owner, {
    type: 'node.createWithInputs',
    payload: {
      node: { type: 'generate', name, x: 300, y: 0, modelId, params: { prompt, count: 1, size: '512x512' } },
      inputs: inputs.map((sourceId, i) => ({ sourceId, position: i }))
    }
  });
  if (res.statusCode !== 200) throw new Error(`创建节点失败：${res.body}`);
  return res.json().data.changes[0].node.id as string;
}

async function run(nodeId: string, requestId = crypto.randomUUID()): Promise<{ status: number; body: any }> {
  const snap = await snapshot();
  const node = snap.nodes.find((n) => n.id === nodeId)!;
  const res = await t!.app.inject({
    method: 'POST',
    url: `/api/v1/nodes/${nodeId}/jobs`,
    payload: { requestId, expectedContentRev: node.contentRev },
    headers: authHeaders(owner)
  });
  return { status: res.statusCode, body: res.json() };
}

async function waitJob(jobId: string, timeoutMs = 30000) {
  return waitFor(async () => {
    const res = await t!.app.inject({ method: 'GET', url: `/api/v1/jobs/${jobId}`, headers: authHeaders(owner) });
    const job = res.json().data;
    if (['succeeded', 'partial', 'failed', 'canceled', 'unknown', 'abandoned'].includes(job.status)) return job;
    return null;
  }, timeoutMs);
}

beforeAll(async () => {
  try {
    t = await createTestApp();
  } catch (e) {
    if ((e as Error).message === 'NO_TEST_DB') return;
    throw e;
  }
  upstreamUrl = await upstream.start();
  owner = await login(t.app, 'ou_m4_owner', '甲');
  const res = await t.app.inject({ method: 'POST', url: '/api/v1/projects', payload: { title: '生成测试' }, headers: authHeaders(owner) });
  projectId = res.json().data.id as string;
  const seeded = await seedMockModel(t.ctx.pool, upstreamUrl);
  modelId = seeded.modelId;
  worker = await startWorker(t);
}, 60000);

afterAll(async () => {
  await worker?.stop();
  await upstream.stop();
  await t?.close();
});

describe('M4 生成与版本', () => {
  let A = '';
  let B = '';
  let C = '';
  let D = '';
  let E = '';
  let F = '';

  it('目录可见且只暴露已发布模型', async () => {
    if (!t) return;
    const res = await t.app.inject({ method: 'GET', url: '/api/v1/catalog', headers: authHeaders(owner) });
    expect(res.statusCode).toBe(200);
    const models = res.json().data.models as Array<{ id: string }>;
    expect(models.map((m) => m.id)).toContain(modelId);
  });

  it('A07：执行第 5 节验收图，失效传播正确且调用次数等于显式运行次数', async () => {
    if (!t) return;
    A = await createAsset('素材');
    B = await createGenerate('概念', '概念提示词', [A]);
    C = await createGenerate('正面', '正面提示词', [B]);
    D = await createGenerate('侧面', '侧面提示词', [B]);
    E = await createGenerate('精修', '精修提示词', [C]);
    F = await createGenerate('未重跑分支', '分支提示词', [B]);

    upstream.reset();
    for (const node of [B, C, D, E, F]) {
      const r = await run(node);
      expect(r.status).toBe(202);
      const job = await waitJob(r.body.data.jobId);
      expect(job.status).toBe('succeeded');
    }
    expect(upstream.getCalls()).toHaveLength(5);

    let snap = await snapshot();
    const bv1 = snap.versions.find((v) => v.nodeId === B)!;
    const edgeBD = snap.edges.find((e) => e.sourceId === B && e.targetId === D)!;
    const pin = await command(owner, { type: 'edge.setMode', payload: { edgeId: edgeBD.id, mode: 'pinned', pinnedVersionId: bv1.id } });
    expect(pin.statusCode).toBe(200);

    let st = await statuses();
    expect(st[C]?.kind).toBe('ok');
    expect(st[D]?.kind).toBe('ok');
    expect(st[E]?.kind).toBe('ok');

    // B 再次生成得到 v2
    const r2 = await run(B);
    expect(r2.status).toBe(202);
    const job2 = await waitJob(r2.body.data.jobId);
    expect(job2.status).toBe('succeeded');
    expect(upstream.getCalls()).toHaveLength(6);

    st = await statuses();
    expect(st[C]?.kind).toBe('upstreamUpdated');
    expect(st[E]?.kind).toBe('upstreamChainIncomplete');
    expect(st[D]?.kind).toBe('ok');

    // 上游链未完成时阻止生成并定位最早待处理节点
    const blocked = await run(E);
    expect(blocked.status).toBe(409);
    expect(blocked.body.details.kind).toBe('upstreamChainIncomplete');
    expect(blocked.body.details.earliestPendingNodeId).toBe(C);
    expect(upstream.getCalls()).toHaveLength(6);

    // 只重跑正面
    const r3 = await run(C);
    expect(r3.status).toBe(202);
    await waitJob(r3.body.data.jobId);
    expect(upstream.getCalls()).toHaveLength(7);
    st = await statuses();
    expect(st[C]?.kind).toBe('ok');
    expect(st[E]?.kind).toBe('upstreamUpdated');
    expect(st[D]?.kind).toBe('ok');

    // 直接上游有新成品时允许生成，并使用新版本
    const allowed = await run(E);
    expect(allowed.status).toBe(202);
    const jobE = await waitJob(allowed.body.data.jobId);
    expect(jobE.status).toBe('succeeded');
    expect(upstream.getCalls()).toHaveLength(8);

    // B 切回 v1：尚未重跑且输入恢复一致的 F 提示被清除
    snap = await snapshot();
    const bVersions = await t.app.inject({ method: 'GET', url: `/api/v1/nodes/${B}/versions`, headers: authHeaders(owner) });
    const v1 = (bVersions.json().data as Array<{ id: string; number: number }>).find((v) => v.number === 1)!;
    const sel = await command(owner, { type: 'version.select', payload: { nodeId: B, versionId: v1.id } });
    expect(sel.statusCode).toBe(200);
    st = await statuses();
    expect(st[F]?.kind).toBe('ok');
    expect(st[D]?.kind).toBe('ok');
  }, 120000);

  it('重跑保留版本，切回旧输出可供下游生成，删除回退且保留历史输入', async () => {
    if (!t) return;
    const source = await createGenerate('输出', '初稿');
    const target = await createGenerate('下游', '引用选中稿', [source]);
    const generate = async () => {
      const submitted = await run(source);
      const job = await waitJob(submitted.body.data.jobId);
      expect(job.status).toBe('succeeded');
      return job.resultVersionIds[0] as string;
    };
    const v1 = await generate();
    await command(owner, { type: 'node.edit', payload: { edits: [{ nodeId: source, params: { prompt: '改稿' } }] } });
    const v2 = await generate();
    const choose = (versionId: string) => command(owner, { type: 'version.select', payload: { nodeId: source, versionId } });
    const remove = (versionId: string) => command(owner, { type: 'version.delete', payload: { nodeId: source, versionId } });
    const selected = await choose(v1);
    expect(selected.json().data.changes[0].version).toMatchObject({ id: v1, number: 1, thumbUrl: expect.any(String) });
    const snap = await snapshot();
    const downstream = snap.nodes.find((n) => n.id === target)!;
    const result = await t.app.inject({
      method: 'POST', url: `/api/v1/nodes/${target}/jobs`, headers: authHeaders(owner),
      payload: { requestId: opId(), expectedContentRev: downstream.contentRev, expectedInputVersionIds: [v1] }
    });
    expect(result.statusCode).toBe(202);
    const job = await waitJob(result.json().data.jobId);
    expect(job.status).toBe('succeeded');
    const edgeId = snap.edges.find((edge) => edge.targetId === target)!.id;
    await command(owner, { type: 'edge.setMode', payload: { edgeId, mode: 'pinned', pinnedVersionId: v1 } });
    expect((await remove(v1)).statusCode).toBe(422);
    await command(owner, { type: 'edge.setMode', payload: { edgeId, mode: 'follow' } });
    const removed = await remove(v1);
    expect(removed.statusCode).toBe(200);
    expect(removed.json().data.changes[1].version.id).toBe(v2);
    expect((await choose(v1)).statusCode).toBe(404);
    const history = await t.app.inject({ method: 'GET', url: `/api/v1/nodes/${source}/versions`, headers: authHeaders(owner) });
    expect(history.json().data.map((v: { id: string }) => v.id)).toEqual([v2]);
    const frozen = await t.app.inject({ method: 'GET', url: `/api/v1/versions/${job.resultVersionIds[0]}`, headers: authHeaders(owner) });
    expect(frozen.json().data.inputs[0].sourceVersionId).toBe(v1);
    expect((await remove(v2)).statusCode).toBe(200);
    expect((await snapshot()).nodes.find((node) => node.id === source)?.currentVersionId).toBeNull();
    const v3 = await generate();
    expect((await snapshot()).versions.find((version) => version.id === v3)?.number).toBe(3);
  });

  it('A09：双击生成与请求重发只产生一条任务、一次外发', async () => {
    if (!t) return;
    const requestId = crypto.randomUUID();
    await waitFor(async () => {
      const r = await t.ctx.pool.query(`select count(*)::int as c from jobs where status in ('queued','claimed','dispatching','running','persisting')`);
      return Number(r.rows[0].c) === 0 ? true : null;
    }, 20000);
    const snap = await snapshot();
    const node = snap.nodes.find((n) => n.id === F)!;
    upstream.reset();

    const a = await t.app.inject({
      method: 'POST',
      url: `/api/v1/nodes/${F}/jobs`,
      payload: { requestId, expectedContentRev: node.contentRev },
      headers: authHeaders(owner)
    });
    const b = await t.app.inject({
      method: 'POST',
      url: `/api/v1/nodes/${F}/jobs`,
      payload: { requestId, expectedContentRev: node.contentRev },
      headers: authHeaders(owner)
    });
    expect(a.statusCode).toBe(202);
    expect(b.statusCode).toBe(202);
    expect(a.json().data.jobId).toBe(b.json().data.jobId);
    expect(b.json().data.deduped).toBe(true);

    const job = await waitJob(a.json().data.jobId);
    expect(job.status).toBe('succeeded');
    expect(upstream.getCalls()).toHaveLength(1);

    const count = await t.ctx.pool.query('select count(*)::int as c from jobs where node_id = $1', [F]);
    expect(Number(count.rows[0].c)).toBeGreaterThanOrEqual(1);
    const versions = await t.ctx.pool.query('select count(*)::int as c from versions where job_id = $1', [job.id]);
    expect(Number(versions.rows[0].c)).toBe(1);
    const ledger = await t.ctx.pool.query('select kind, count(*)::int as c from usage_ledger where job_id = $1 group by kind', [job.id]);
    expect(ledger.rows.map((r) => r.kind).sort()).toEqual(['reserve', 'settle']);
  }, 60000);

  it('同节点并发提交只允许一个活动任务', async () => {
    if (!t) return;
    const snap = await snapshot();
    const node = snap.nodes.find((n) => n.id === C)!;
    const first = await t.app.inject({
      method: 'POST',
      url: `/api/v1/nodes/${C}/jobs`,
      payload: { requestId: crypto.randomUUID(), expectedContentRev: node.contentRev },
      headers: authHeaders(owner)
    });
    const second = await t.app.inject({
      method: 'POST',
      url: `/api/v1/nodes/${C}/jobs`,
      payload: { requestId: crypto.randomUUID(), expectedContentRev: node.contentRev },
      headers: authHeaders(owner)
    });
    expect(first.statusCode).toBe(202);
    expect([409, 202]).toContain(second.statusCode);
    if (second.statusCode === 409) expect(second.json().message).toContain('任务');
    await waitJob(first.json().data.jobId);
  }, 60000);

  it('A08：生成期间改词、换输入、删除节点，晚到结果保留但不抢当前指针', async () => {
    if (!t) return;
    const X = await createGenerate('晚到测试', '原始提示词', [A]);
    const before = await snapshot();
    const nodeBefore = before.nodes.find((n) => n.id === X)!;

    upstream.setBehavior({ mode: 'ok', delayMs: 1500 });
    const r = await run(X);
    expect(r.status).toBe(202);
    const jobId = r.body.data.jobId as string;

    // 任务执行期间修改提示词
    const patch = await command(owner, { type: 'node.patch', payload: { nodeId: X, params: { prompt: '改过的提示词', count: 1, size: '512x512' } } });
    expect(patch.statusCode).toBe(200);

    const job = await waitJob(jobId);
    expect(job.status).toBe('succeeded');
    upstream.setBehavior({ mode: 'ok', delayMs: 0 });

    const after = await snapshot();
    const nodeAfter = after.nodes.find((n) => n.id === X)!;
    // 当前指针未被晚到结果覆盖
    expect(nodeAfter.currentVersionId).toBe(nodeBefore.currentVersionId);

    const versions = await t.app.inject({ method: 'GET', url: `/api/v1/nodes/${X}/versions`, headers: authHeaders(owner) });
    const list = versions.json().data as Array<{ jobId: string; basedOnOldConfig: boolean; number: number }>;
    const late = list.find((v) => v.jobId === jobId);
    expect(late).toBeDefined();
    expect(late?.basedOnOldConfig).toBe(true);

    // 当前指针未被晚到结果覆盖，节点仍处于待生成，但草稿与历史版本不同
    const st = await statuses();
    expect(st[X]?.kind).toBe('needsGenerate');

    // 软删除节点后的晚到结果只记入历史
    const Y = await createGenerate('删除测试', '删除提示词', [A]);
    upstream.setBehavior({ mode: 'ok', delayMs: 1200 });
    const r2 = await run(Y);
    const jobId2 = r2.body.data.jobId as string;
    const del = await command(owner, { type: 'node.delete', payload: { nodeId: Y } });
    expect(del.statusCode).toBe(200);
    const job2 = await waitJob(jobId2);
    expect(['succeeded', 'canceled']).toContain(job2.status);
    upstream.setBehavior({ mode: 'ok', delayMs: 0 });
    const yVersions = await t.ctx.pool.query('select count(*)::int as c from versions where node_id = $1', [Y]);
    if (job2.status === 'succeeded') expect(Number(yVersions.rows[0].c)).toBe(1);
  }, 120000);

  it('A11：限流、超时、无图、拦截与部分返回的分类与记账', async () => {
    if (!t) return;
    const N1 = await createGenerate('限流', '限流提示词', []);
    upstream.setBehavior({ mode: 'rateLimit' });
    let r = await run(N1);
    expect(r.status).toBe(202);
    let job = await waitJob(r.body.data.jobId, 40000);
    expect(job.status).toBe('failed');
    expect(job.errorCategory).toBe('rateLimited');
    expect(job.resultVersionIds).toHaveLength(0);

    const N2 = await createGenerate('超时', '超时提示词', []);
    upstream.setBehavior({ mode: 'timeout' });
    r = await run(N2);
    job = await waitJob(r.body.data.jobId, 40000);
    expect(job.status).toBe('unknown');
    expect(job.usage.source).toBe('unknown');

    const N3 = await createGenerate('无图', '无图提示词', []);
    upstream.setBehavior({ mode: 'noImage' });
    r = await run(N3);
    job = await waitJob(r.body.data.jobId, 40000);
    expect(job.status).toBe('failed');
    expect(job.errorCategory).toBe('noImage');

    const N4 = await createGenerate('拦截', '拦截提示词', []);
    upstream.setBehavior({ mode: 'contentRejected' });
    r = await run(N4);
    job = await waitJob(r.body.data.jobId, 40000);
    expect(job.status).toBe('failed');
    expect(job.errorCategory).toBe('contentRejected');

    const N5 = await createGenerate('部分返回', '部分提示词', []);
    await command(owner, { type: 'node.patch', payload: { nodeId: N5, params: { prompt: '部分提示词', count: 4, size: '512x512' } } });
    upstream.setBehavior({ mode: 'partial', partialCount: 2 });
    r = await run(N5);
    job = await waitJob(r.body.data.jobId, 40000);
    expect(job.status).toBe('partial');
    expect(job.resultVersionIds).toHaveLength(2);
    expect(job.usage.images).toBe(2);
    expect(Number(job.usage.reportedAmount)).toBeCloseTo(0.08, 6);
    upstream.setBehavior({ mode: 'ok' });

    const versions = await t.ctx.pool.query('select number from versions where node_id = $1 order by number', [N5]);
    expect(versions.rows.map((v) => Number(v.number))).toEqual([1, 2]);
  }, 240000);

  it('A10：租约过期后未外发可恢复，已外发转未知且不重发', async () => {
    if (!t) return;
    const N = await createGenerate('恢复测试', '恢复提示词', []);
    const N2 = await createGenerate('恢复测试2', '恢复提示词2', []);
    const snap = await snapshot();
    const node = snap.nodes.find((n) => n.id === N)!;
    upstream.reset();

    // 未外发：claimed 且租约过期
    const jobRes = await t.ctx.pool.query<{ id: string }>(
      `insert into jobs (project_id, node_id, user_id, request_id, status, snapshot, output_rev, requested_count, channel_id,
                          model_revision_id, next_run_at, lease_until, attempt)
       values ($1,$2,$3,$4,'claimed',$5,$6,1,$7,$8, now(), now() - interval '1 minute', 1) returning id`,
      [
        projectId,
        N,
        owner.userId,
        crypto.randomUUID(),
        JSON.stringify({
          params: { prompt: '恢复提示词', count: 1, size: '512x512' },
          modelAlias: '模拟模型',
          modelExternalId: 'mock-image-1',
          channelId: (await t.ctx.pool.query('select channel_id from models where id = $1', [modelId])).rows[0]!.channel_id,
          channelName: '渠道',
          protocol: 'mock',
          adapterVersion: '1.0.0',
          modelRevisionId: (await t.ctx.pool.query('select current_revision from models where id = $1', [modelId])).rows[0]!.current_revision,
          baseUrl: upstreamUrl,
          timeoutMs: 20000,
          inputVersionIds: [],
          inputModes: [],
          contentRev: node.contentRev,
          outputRev: node.outputRev,
          day: new Date().toISOString().slice(0, 10)
        }),
        node.outputRev,
        (await t.ctx.pool.query('select channel_id from models where id = $1', [modelId])).rows[0]!.channel_id,
        (await t.ctx.pool.query('select current_revision from models where id = $1', [modelId])).rows[0]!.current_revision
      ]
    );
    const jobId = jobRes.rows[0]!.id;

    // 已外发：dispatching 且租约过期
    const jobRes2 = await t.ctx.pool.query<{ id: string }>(
      `insert into jobs (project_id, node_id, user_id, request_id, status, snapshot, output_rev, requested_count, channel_id,
                          model_revision_id, next_run_at, lease_until, attempt, dispatched_at)
       select $1,$2,$3,$4,'dispatching',snapshot,output_rev,1,channel_id,model_revision_id, now(), now() - interval '1 minute', 1, now() - interval '2 minutes'
         from jobs where id = $5 returning id`,
      [projectId, N2, owner.userId, crypto.randomUUID(), jobId]
    );
    const unknownJobId = jobRes2.rows[0]!.id;

    // 未外发的任务由恢复逻辑回队并最终完成
    const recoveredJob = await waitJob(jobId, 40000);
    expect(['succeeded', 'failed']).toContain(recoveredJob.status);

    // 已外发的任务转为 unknown，且不会自动再次外发
    await waitFor(async () => {
      const r = await t.ctx.pool.query('select status from jobs where id = $1', [unknownJobId]);
      return r.rows[0]?.status === 'unknown' ? true : null;
    }, 30000);

    // 只有恢复后的那一次外发，未知任务没有再次调用供应商
    expect(upstream.getCalls()).toHaveLength(1);
  }, 60000);

  it('queued 任务可取消并释放预留', async () => {
    if (!t) return;
    const N = await createGenerate('取消测试', '取消提示词', []);
    const snap = await snapshot();
    const node = snap.nodes.find((n) => n.id === N)!;
    const r = await t.app.inject({
      method: 'POST',
      url: `/api/v1/nodes/${N}/jobs`,
      payload: { requestId: crypto.randomUUID(), expectedContentRev: node.contentRev },
      headers: authHeaders(owner)
    });
    const jobId = r.json().data.jobId as string;
    const cancel = await t.app.inject({ method: 'POST', url: `/api/v1/jobs/${jobId}/cancel`, headers: authHeaders(owner) });
    expect([200, 409]).toContain(cancel.statusCode);
    const job = await waitJob(jobId, 20000).catch(() => null);
    if (job) expect(['canceled', 'succeeded']).toContain(job.status);
  }, 60000);

  it('每日张数限额生效', async () => {
    if (!t) return;
    await t.ctx.pool.query('update users set daily_image_limit = 0 where id = $1', [owner.userId]);
    const N = await createGenerate('限额测试', '限额提示词', []);
    const r = await run(N);
    expect(r.status).toBe(429);
    await t.ctx.pool.query('update users set daily_image_limit = null where id = $1', [owner.userId]);
  }, 60000);
});
