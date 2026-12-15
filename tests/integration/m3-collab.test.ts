import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { authHeaders, createTestApp, login, type TestApp, type TestSession } from './helpers.js';

let t: TestApp | null = null;
let a: TestSession;
let b: TestSession;
let projectId: string;

const opId = () => crypto.randomUUID();

async function cmd(s: TestSession, body: Record<string, unknown>) {
  return t!.app.inject({
    method: 'POST',
    url: `/api/v1/projects/${projectId}/commands`,
    payload: { opId: opId(), projectId, baseSeq: 0, ...body },
    headers: authHeaders(s)
  });
}

async function snapshot() {
  const res = await t!.app.inject({ method: 'GET', url: `/api/v1/projects/${projectId}/snapshot`, headers: authHeaders(a) });
  return res.json().data as {
    headSeq: number;
    nodes: Array<{ id: string; name: string; contentRev: number; layoutRev: number }>;
    edges: Array<{ id: string; sourceId: string; targetId: string; position: number }>;
  };
}

beforeAll(async () => {
  try {
    t = await createTestApp();
  } catch (e) {
    if ((e as Error).message === 'NO_TEST_DB') return;
    throw e;
  }
  a = await login(t.app, 'ou_m3_a', '甲');
  b = await login(t.app, 'ou_m3_b', '乙');
  const res = await t.app.inject({ method: 'POST', url: '/api/v1/projects', payload: { title: '协作测试' }, headers: authHeaders(a) });
  projectId = res.json().data.id as string;
  await t.app.inject({ method: 'PUT', url: `/api/v1/projects/${projectId}/members/${b.userId}`, payload: { role: 'editor' }, headers: authHeaders(a) });
});

afterAll(async () => {
  await t?.close();
});

describe('M3 协作', () => {
  it('A04：两人同时编辑不同节点都能保存', async () => {
    if (!t) return;
    const n1 = (await cmd(a, { type: 'node.create', payload: { type: 'note', name: '甲的便签', x: 0, y: 0 } })).json().data.changes[0].node.id as string;
    const n2 = (await cmd(b, { type: 'node.create', payload: { type: 'note', name: '乙的便签', x: 200, y: 0 } })).json().data.changes[0].node.id as string;

    const [r1, r2] = await Promise.all([
      cmd(a, { type: 'node.patch', payload: { nodeId: n1, name: '甲改过' } }),
      cmd(b, { type: 'node.patch', payload: { nodeId: n2, name: '乙改过' } })
    ]);
    expect(r1.statusCode).toBe(200);
    expect(r2.statusCode).toBe(200);

    const snap = await snapshot();
    expect(snap.nodes.find((n) => n.id === n1)?.name).toBe('甲改过');
    expect(snap.nodes.find((n) => n.id === n2)?.name).toBe('乙改过');
  });

  it('同节点参数、名称、位置可同时改，两个用户互不遮盖，批量校验失败时整批回滚', async () => {
    if (!t) return;
    const create = async (prompt: string) => {
      const result = await cmd(a, { type: 'node.create', payload: { type: 'generate', x: 0, y: 0, params: { prompt, count: 1 } } });
      return result.json().data.changes[0].node.id as string;
    };
    const first = await create('第一张');
    const second = await create('第二张');
    const edit = (user: TestSession, edits: unknown[]) => cmd(user, { type: 'node.edit', payload: { edits } });
    const responses = await Promise.all([
      edit(a, [{ nodeId: first, params: { prompt: '新提示词' } }]),
      edit(b, [{ nodeId: first, name: '新名字', params: { size: '1024x1024' } }]),
      cmd(b, { type: 'node.moveMany', payload: { moves: [{ nodeId: first, x: 88, y: -41 }] } })
    ]);
    expect(responses.map((response) => response.statusCode)).toEqual([200, 200, 200]);
    const batch = await edit(a, [first, second].map((nodeId) => ({ nodeId, params: { count: 3 } })));
    expect(batch.statusCode).toBe(200);
    const failed = await edit(b, [{ nodeId: first, params: { count: 2 } }, { nodeId: second, params: { count: 99 } }]);
    expect(failed.statusCode).toBe(422);
    const snap = await snapshot();
    expect(snap.nodes.find((node) => node.id === first)).toMatchObject({
      name: '新名字', x: 88, y: -41, params: { prompt: '新提示词', size: '1024x1024', count: 3 }
    });
    expect(snap.nodes.find((node) => node.id === second)).toMatchObject({ params: { prompt: '第二张', count: 3 } });
    const reset = await edit(b, [{ nodeId: first, params: { size: null } }]);
    expect(reset.json().data.changes[0].node.params).toEqual({ prompt: '新提示词', count: 3 });
  });

  it('A04：同时抢同一节点只有一人可写，另一人收到 423', async () => {
    if (!t) return;
    const nodeId = (await cmd(a, { type: 'node.create', payload: { type: 'note', name: '争用', x: 400, y: 0 } })).json().data.changes[0].node.id as string;

    const [la, lb] = await Promise.all([
      t.app.inject({ method: 'POST', url: `/api/v1/projects/${projectId}/leases`, payload: { nodeIds: [nodeId], tabId: 'tab-a' }, headers: authHeaders(a) }),
      t.app.inject({ method: 'POST', url: `/api/v1/projects/${projectId}/leases`, payload: { nodeIds: [nodeId], tabId: 'tab-b' }, headers: authHeaders(b) })
    ]);
    const codes = [la.statusCode, lb.statusCode].sort();
    expect(codes).toEqual([200, 423]);

    const winner = la.statusCode === 200 ? a : b;
    const loser = la.statusCode === 200 ? b : a;
    const okWrite = await cmd(winner, { type: 'node.patch', payload: { nodeId, name: '获锁者写入' } });
    expect(okWrite.statusCode).toBe(200);
    const blocked = await cmd(loser, { type: 'node.patch', payload: { nodeId, name: '未获锁写入' } });
    expect(blocked.statusCode).toBe(423);

    const snap = await snapshot();
    expect(snap.nodes.find((n) => n.id === nodeId)?.name).toBe('获锁者写入');
  });

  it('A05：事件被清理后返回重置指令，正常窗口内可补拉', async () => {
    if (!t) return;
    const before = await t.app.inject({ method: 'GET', url: `/api/v1/projects/${projectId}/events?after=0`, headers: authHeaders(a) });
    expect(before.statusCode).toBe(200);
    const head = before.json().data.headSeq as number;

    const tail = await t.app.inject({ method: 'GET', url: `/api/v1/projects/${projectId}/events?after=${head - 1}`, headers: authHeaders(a) });
    expect(tail.json().data.events.length).toBeGreaterThanOrEqual(1);

    // 模拟保留期外的日志清理
    await t.ctx.pool.query("delete from project_events where project_id = $1 and seq <= $2", [projectId, head - 2]);
    const stale = await t.app.inject({ method: 'GET', url: `/api/v1/projects/${projectId}/events?after=0`, headers: authHeaders(a) });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().details.resetRequired).toBe(true);
  });

  it('A06：撤销被他人随后修改的操作会被拒绝，他人修改不被回滚', async () => {
    if (!t) return;
    const nodeId = (await cmd(a, { type: 'node.create', payload: { type: 'note', name: '撤销目标', x: 600, y: 0 } })).json().data.changes[0].node.id as string;
    const first = await cmd(a, { type: 'node.patch', payload: { nodeId, name: '甲的修改' } });
    const revAfterA = (first.json().data.changes[0].node as { contentRev: number }).contentRev;

    const byB = await cmd(b, { type: 'node.patch', payload: { nodeId, name: '乙的修改' } });
    expect(byB.statusCode).toBe(200);

    // 甲的逆命令带着旧修订号提交
    const undo = await cmd(a, { type: 'node.patch', payload: { nodeId, name: '撤销目标' }, expectedRevs: { [nodeId]: revAfterA } });
    expect(undo.statusCode).toBe(409);

    const snap = await snapshot();
    expect(snap.nodes.find((n) => n.id === nodeId)?.name).toBe('乙的修改');
  });

  it('A16：两人同时新增互相成环的边，事务串行后不出现环', async () => {
    if (!t) return;
    const x = (await cmd(a, { type: 'node.create', payload: { type: 'generate', name: 'X', x: 0, y: 300 } })).json().data.changes[0].node.id as string;
    const y = (await cmd(b, { type: 'node.create', payload: { type: 'generate', name: 'Y', x: 300, y: 300 } })).json().data.changes[0].node.id as string;

    const [r1, r2] = await Promise.all([
      cmd(a, { type: 'edge.connect', payload: { sourceId: x, targetId: y } }),
      cmd(b, { type: 'edge.connect', payload: { sourceId: y, targetId: x } })
    ]);
    const codes = [r1.statusCode, r2.statusCode].sort();
    expect(codes).toEqual([200, 422]);

    const edges = await t.ctx.pool.query('select source_id, target_id from edges where project_id = $1 and deleted_at is null', [projectId]);
    const pairs = edges.rows.map((r) => `${r.source_id}->${r.target_id}`);
    expect(pairs).not.toContain(`${x}->${y}` + `|${y}->${x}`);
    const both = pairs.includes(`${x}->${y}`) && pairs.includes(`${y}->${x}`);
    expect(both).toBe(false);
  });

  it('A16：同时重排与删除来源后不出现重复位置或悬空边', async () => {
    if (!t) return;
    const assets: string[] = [];
    for (let i = 0; i < 3; i++) {
      assets.push((await cmd(a, { type: 'node.create', payload: { type: 'asset', name: `素材${i}`, x: i * 100, y: 600 } })).json().data.changes[0].node.id as string);
    }
    const target = (await cmd(a, {
      type: 'node.createWithInputs',
      payload: { node: { type: 'generate', name: '重排目标', x: 500, y: 600 }, inputs: assets.map((sourceId, i) => ({ sourceId, position: i })) }
    })).json().data.changes[0].node.id as string;

    const snap = await snapshot();
    const edges = snap.edges.filter((e) => e.targetId === target).sort((p, q) => p.position - q.position);
    const ids = edges.map((e) => e.id);

    const [reorder, del] = await Promise.all([
      cmd(b, { type: 'edge.reorder', payload: { targetId: target, edgeIds: [...ids].reverse() } }),
      cmd(a, { type: 'node.delete', payload: { nodeId: assets[0] } })
    ]);
    expect([200, 409, 422]).toContain(reorder.statusCode);
    expect(del.statusCode).toBe(200);

    const after = await t.ctx.pool.query<{ position: number; target_id: string }>(
      'select position, target_id from edges where target_id = $1 and deleted_at is null order by position',
      [target]
    );
    const positions = after.rows.map((r) => Number(r.position));
    expect(new Set(positions).size).toBe(positions.length);
    expect(positions).toEqual(positions.map((_, i) => i));

    const dangling = await t.ctx.pool.query(
      `select count(*)::int as c from edges e
         join nodes s on s.id = e.source_id
        where e.project_id = $1 and e.deleted_at is null and s.deleted_at is not null`,
      [projectId]
    );
    expect(Number(dangling.rows[0].c)).toBe(0);
  });

  it('撤权后拒绝后续读写并清理锁', async () => {
    if (!t) return;
    const nodeId = (await cmd(a, { type: 'node.create', payload: { type: 'note', name: '锁测试', x: 900, y: 0 } })).json().data.changes[0].node.id as string;
    const lease = await t.app.inject({ method: 'POST', url: `/api/v1/projects/${projectId}/leases`, payload: { nodeIds: [nodeId], tabId: 'tab-b' }, headers: authHeaders(b) });
    expect(lease.statusCode).toBe(200);

    await t.app.inject({ method: 'DELETE', url: `/api/v1/projects/${projectId}/members/${b.userId}`, headers: authHeaders(a) });

    const read = await t.app.inject({ method: 'GET', url: `/api/v1/projects/${projectId}/snapshot`, headers: authHeaders(b) });
    expect(read.statusCode).toBe(404);
    const write = await cmd(b, { type: 'node.patch', payload: { nodeId, name: '越权' } });
    expect(write.statusCode).toBe(404);

    const leases = await t.ctx.pool.query('select count(*)::int as c from node_leases where project_id = $1 and user_id = $2', [projectId, b.userId]);
    expect(Number(leases.rows[0].c)).toBe(0);
  });
});
