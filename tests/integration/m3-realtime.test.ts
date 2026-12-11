import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { io, type Socket } from 'socket.io-client';
import { randomUUID } from 'node:crypto';
import { authHeaders, createTestApp, login, type TestApp, type TestSession } from './helpers.js';

let t: TestApp | null = null;
let a: TestSession;
let b: TestSession;
let projectId: string;
let baseUrl = '';
const sockets: Socket[] = [];

function connect(s: TestSession): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = io(baseUrl, {
      transports: ['websocket'],
      extraHeaders: { cookie: s.cookie },
      reconnection: false
    });
    sockets.push(socket);
    socket.on('connect', () => resolve(socket));
    socket.on('connect_error', (e) => reject(e));
  });
}

function join(socket: Socket, projectId: string): Promise<{ headSeq: number }> {
  return new Promise((resolve, reject) => {
    socket.emit('project.join', { projectId }, (res: { ok: boolean; headSeq?: number; message?: string }) => {
      if (res.ok) resolve({ headSeq: res.headSeq ?? 0 });
      else reject(new Error(res.message ?? '加入失败'));
    });
  });
}

function once<T>(socket: Socket, event: string, timeoutMs = 8000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`等待事件超时：${event}`)), timeoutMs);
    socket.once(event, (payload: T) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

beforeAll(async () => {
  try {
    t = await createTestApp({ realHub: true });
  } catch (e) {
    if ((e as Error).message === 'NO_TEST_DB') return;
    throw e;
  }
  a = await login(t.app, 'ou_rt_a', '甲');
  b = await login(t.app, 'ou_rt_b', '乙');
  const res = await t.app.inject({ method: 'POST', url: '/api/v1/projects', payload: { title: '实时测试' }, headers: authHeaders(a) });
  projectId = res.json().data.id as string;
  await t.app.inject({ method: 'PUT', url: `/api/v1/projects/${projectId}/members/${b.userId}`, payload: { role: 'editor' }, headers: authHeaders(a) });
  await t.app.listen({ port: 0, host: '127.0.0.1' });
  const addr = t.app.server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  baseUrl = `http://127.0.0.1:${port}`;
}, 60000);

afterAll(async () => {
  for (const s of sockets) s.close();
  await t?.close();
});

describe('M3 实时通道', () => {
  it('两个客户端加入同一项目，甲提交的连线乙能收到', async () => {
    if (!t) return;
    const sa = await connect(a);
    const sb = await connect(b);
    await join(sa, projectId);
    await join(sb, projectId);

    const src = await t.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/commands`,
      payload: { opId: randomUUID(), projectId, baseSeq: 0, type: 'node.create', payload: { type: 'asset', name: '素材', x: 0, y: 0 } },
      headers: authHeaders(a)
    });
    const sourceId = src.json().data.changes[0].node.id as string;
    const tgt = await t.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/commands`,
      payload: { opId: randomUUID(), projectId, baseSeq: 0, type: 'node.create', payload: { type: 'generate', name: '生图', x: 300, y: 0 } },
      headers: authHeaders(a)
    });
    const targetId = tgt.json().data.changes[0].node.id as string;

    const edgeOpId = randomUUID();
    const eventPromise = new Promise<{ kind: string; seq: number; opId: string | null; payload: { changes: Array<{ op: string; edge?: { sourceId: string; targetId: string } }> } }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('等待连线事件超时')), 8000);
      const handler = (ev: any) => {
        if (ev.opId !== edgeOpId) return; // 忽略此前命令的事件
        clearTimeout(timer);
        sb.off('project.event', handler);
        resolve(ev);
      };
      sb.on('project.event', handler);
    });
    const res = await t.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/commands`,
      payload: { opId: edgeOpId, projectId, baseSeq: 0, type: 'edge.connect', payload: { sourceId, targetId } },
      headers: authHeaders(a)
    });
    expect(res.statusCode).toBe(200);

    const event = await eventPromise;
    expect(event.kind).toBe('edge.created');
    const edge = event.payload.changes.find((c) => c.op === 'edge.upsert')?.edge;
    expect(edge?.sourceId).toBe(sourceId);
    expect(edge?.targetId).toBe(targetId);
  }, 60000);

  it('在线状态与租约变更会广播', async () => {
    if (!t) return;
    const sa = await connect(a);
    const sb = await connect(b);
    await join(sa, projectId);
    await join(sb, projectId);

    const presencePromise = once<{ users: Array<{ userId: string; selection: string[] }> }>(sa, 'presence.changed');
    sb.emit('presence.update', { projectId, selection: [], cursor: { x: 10, y: 20 } });
    const presence = await presencePromise;
    expect(presence.users.some((u) => u.userId === b.userId)).toBe(true);

    const snap = await t.app.inject({ method: 'GET', url: `/api/v1/projects/${projectId}/snapshot`, headers: authHeaders(a) });
    const nodeId = snap.json().data.nodes[0].id as string;

    const leasePromise = once<{ nodeId: string; lease: { userId: string } | null }>(sb, 'lease.changed');
    const lease = await t.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/leases`,
      payload: { nodeIds: [nodeId], tabId: 'tab-a' },
      headers: authHeaders(a)
    });
    expect(lease.statusCode).toBe(200);
    const leaseEvent = await leasePromise;
    expect(leaseEvent.nodeId).toBe(nodeId);
    expect(leaseEvent.lease?.userId).toBe(a.userId);
  }, 60000);

  it('撤权后实时订阅收到 project.revoked', async () => {
    if (!t) return;
    const sb = await connect(b);
    await join(sb, projectId);

    const revoked = once<{ projectId: string; reason: string }>(sb, 'project.revoked');
    await t.app.inject({ method: 'DELETE', url: `/api/v1/projects/${projectId}/members/${b.userId}`, headers: authHeaders(a) });
    const event = await revoked;
    expect(event.projectId).toBe(projectId);
  }, 60000);

  it('未登录的握手被拒绝', async () => {
    if (!t) return;
    await expect(
      new Promise((resolve, reject) => {
        const socket = io(baseUrl, { transports: ['websocket'], reconnection: false });
        sockets.push(socket);
        socket.on('connect', () => resolve(true));
        socket.on('connect_error', (e) => reject(e));
      })
    ).rejects.toBeDefined();
  }, 30000);
});
