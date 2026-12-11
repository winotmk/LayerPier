import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { authHeaders, createTestApp, login, type TestApp, type TestSession } from './helpers.js';

let t: TestApp | null = null;
let owner: TestSession;
let projectId: string;
const editors: TestSession[] = [];
const results: Record<string, unknown> = {};

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx]!;
}

beforeAll(async () => {
  try {
    t = await createTestApp();
  } catch (e) {
    if ((e as Error).message === 'NO_TEST_DB') return;
    throw e;
  }
  owner = await login(t.app, 'ou_perf_owner', '压测所有者');
  const res = await t.app.inject({ method: 'POST', url: '/api/v1/projects', payload: { title: '压测项目' }, headers: authHeaders(owner) });
  projectId = res.json().data.id as string;

  for (let i = 0; i < 8; i++) {
    const s = await login(t.app, `ou_perf_editor_${i}`, `编辑者${i}`);
    editors.push(s);
    await t.app.inject({ method: 'PUT', url: `/api/v1/projects/${projectId}/members/${s.userId}`, payload: { role: 'editor' }, headers: authHeaders(owner) });
  }

  // 直接写入 300 节点与 500 条边的固定样本（满足边规则：无环、位置唯一、来源不重复）
  const client = await t.ctx.pool.connect();
  try {
    await client.query('begin');
    const assetIds: string[] = [];
    const genIds: string[] = [];
    for (let i = 0; i < 150; i++) {
      const id = randomUUID();
      assetIds.push(id);
      await client.query(
        `insert into nodes (id, project_id, type, name, x, y, params) values ($1,$2,'asset',$3,$4,$5,'{}'::jsonb)`,
        [id, projectId, `素材${i}`, (i % 15) * 260, Math.floor(i / 15) * 180]
      );
    }
    for (let i = 0; i < 150; i++) {
      const id = randomUUID();
      genIds.push(id);
      await client.query(
        `insert into nodes (id, project_id, type, name, x, y, params) values ($1,$2,'generate',$3,$4,$5,$6)`,
        [id, projectId, `生图${i}`, 4200 + (i % 15) * 260, Math.floor(i / 15) * 180, JSON.stringify({ prompt: `提示词${i}`, count: 1 })]
      );
    }
    let edgeCount = 0;
    for (let g = 0; g < genIds.length && edgeCount < 500; g++) {
      const sources = [assetIds[g % 150]!, assetIds[(g + 1) % 150]!, assetIds[(g + 2) % 150]!, assetIds[(g + 3) % 150]!];
      const unique = [...new Set(sources)];
      for (let p = 0; p < unique.length && edgeCount < 500; p++) {
        await client.query(
          `insert into edges (id, project_id, source_id, target_id, position, mode) values ($1,$2,$3,$4,$5,'follow')`,
          [randomUUID(), projectId, unique[p]!, genIds[g]!, p]
        );
        edgeCount++;
      }
    }
    await client.query('commit');
  } catch (e) {
    await client.query('rollback');
    throw e;
  } finally {
    client.release();
  }
}, 120000);

afterAll(async () => {
  if (t) {
    await mkdir(join(process.cwd(), 'tests', 'results'), { recursive: true });
    await writeFile(join(process.cwd(), 'tests', 'results', 'perf.json'), JSON.stringify(results, null, 2), 'utf8');
  }
  await t?.close();
});

describe('M6 性能门槛（服务端可测部分）', () => {
  it('300 节点 / 500 边的快照加载在可接受范围内', async () => {
    if (!t) return;
    const samples: number[] = [];
    for (let i = 0; i < 5; i++) {
      const start = performance.now();
      const res = await t.app.inject({ method: 'GET', url: `/api/v1/projects/${projectId}/snapshot`, headers: authHeaders(owner) });
      samples.push(performance.now() - start);
      expect(res.statusCode).toBe(200);
      const data = res.json().data as { nodes: unknown[]; edges: unknown[] };
      expect(data.nodes).toHaveLength(300);
      expect(data.edges).toHaveLength(500);
    }
    const median = percentile(samples, 50);
    results.snapshot300MedianMs = Math.round(median);
    results.snapshot300P95Ms = Math.round(percentile(samples, 95));
    expect(median).toBeLessThan(2000);
  }, 120000);

  it('8 人同时编辑不同节点时命令确认 p95 不高于 300ms', async () => {
    if (!t) return;
    const snap = await t.app.inject({ method: 'GET', url: `/api/v1/projects/${projectId}/snapshot`, headers: authHeaders(owner) });
    const nodes = (snap.json().data.nodes as Array<{ id: string; type: string; contentRev: number }>).filter((n) => n.type === 'generate').slice(0, 8);

    const latencies: number[] = [];
    await Promise.all(
      editors.map(async (s, i) => {
        const node = nodes[i]!;
        const start = performance.now();
        const res = await t.app.inject({
          method: 'POST',
          url: `/api/v1/projects/${projectId}/commands`,
          payload: {
            opId: randomUUID(),
            projectId,
            baseSeq: 0,
            type: 'node.patch',
            payload: { nodeId: node.id, name: `并发改名${i}` },
            expectedRevs: { [node.id]: node.contentRev }
          },
          headers: authHeaders(s)
        });
        latencies.push(performance.now() - start);
        expect(res.statusCode).toBe(200);
      })
    );

    const p95 = percentile(latencies, 95);
    results.commandConfirmP95Ms = Math.round(p95);
    results.commandConfirmMedianMs = Math.round(percentile(latencies, 50));
    results.concurrentEditors = editors.length;
    expect(p95).toBeLessThan(300);
  }, 120000);

  it('事件补拉与状态计算在 300 节点规模下可用', async () => {
    if (!t) return;
    const start = performance.now();
    const statuses = await t.app.inject({ method: 'GET', url: `/api/v1/projects/${projectId}/statuses`, headers: authHeaders(owner) });
    const statusMs = performance.now() - start;
    expect(statuses.statusCode).toBe(200);
    expect((statuses.json().data as unknown[]).length).toBe(300);

    const evStart = performance.now();
    const events = await t.app.inject({ method: 'GET', url: `/api/v1/projects/${projectId}/events?after=0`, headers: authHeaders(owner) });
    const eventMs = performance.now() - evStart;
    expect(events.statusCode).toBe(200);

    results.statusComputeMs = Math.round(statusMs);
    results.eventsFetchMs = Math.round(eventMs);
    expect(statusMs).toBeLessThan(2000);
  }, 120000);
});
