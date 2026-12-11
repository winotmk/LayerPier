import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import sharp from 'sharp';
import { authHeaders, createTestApp, login, multipartBody, type TestApp, type TestSession } from './helpers.js';

let t: TestApp | null = null;
let owner: TestSession;
let other: TestSession;
let projectId: string;

const opId = () => crypto.randomUUID();

async function command(s: TestSession, body: Record<string, unknown>) {
  return t!.app.inject({
    method: 'POST',
    url: `/api/v1/projects/${projectId}/commands`,
    payload: { opId: opId(), projectId, baseSeq: 0, ...body },
    headers: authHeaders(s)
  });
}

async function upload(s: TestSession, buf: Buffer, filename = 'a.png', type = 'image/png') {
  const { body, headers } = multipartBody('file', filename, type, buf);
  return t!.app.inject({
    method: 'POST',
    url: `/api/v1/projects/${projectId}/files`,
    payload: body,
    headers: authHeaders(s, headers)
  });
}

async function makePng(w = 64, h = 48, color = { r: 200, g: 30, b: 30 }) {
  return sharp({ create: { width: w, height: h, channels: 3, background: color } }).png().toBuffer();
}

beforeAll(async () => {
  try {
    t = await createTestApp();
  } catch (e) {
    if ((e as Error).message === 'NO_TEST_DB') return;
    throw e;
  }
  owner = await login(t.app, 'ou_m2_owner', '甲');
  other = await login(t.app, 'ou_m2_other', '乙');
  const res = await t.app.inject({ method: 'POST', url: '/api/v1/projects', payload: { title: '画布测试' }, headers: authHeaders(owner) });
  projectId = res.json().data.id as string;
  await t.app.inject({
    method: 'PUT',
    url: `/api/v1/projects/${projectId}/members/${other.userId}`,
    payload: { role: 'editor' },
    headers: authHeaders(owner)
  });
});

afterAll(async () => {
  await t?.close();
});

describe('M2 画布与保存', () => {
  let assetIds: string[] = [];
  let genId = '';

  it('拖入三图：上传后绑定为素材节点版本（A03）', async () => {
    if (!t) return;
    for (let i = 0; i < 3; i++) {
      const up = await upload(owner, await makePng(40 + i, 30, { r: 10 * i, g: 100, b: 200 }));
      expect(up.statusCode).toBe(201);
      const fileId = up.json().data.id as string;
      expect(up.json().data.state).toBe('staged');

      const created = await command(owner, { type: 'node.create', payload: { type: 'asset', x: i * 300, y: 0 } });
      expect(created.statusCode).toBe(200);
      const nodeId = created.json().data.changes[0].node.id as string;

      const attached = await command(owner, { type: 'asset.attach', payload: { nodeId, fileId } });
      expect(attached.statusCode).toBe(200);
      const changes = attached.json().data.changes as Array<{ op: string; version?: { number: number }; node?: { currentVersionId: string } }>;
      expect(changes[0].op).toBe('version.created');
      expect(changes[0].version?.number).toBe(1);
      assetIds.push(nodeId);
    }

    const snap = await t.app.inject({ method: 'GET', url: `/api/v1/projects/${projectId}/snapshot`, headers: authHeaders(owner) });
    const data = snap.json().data as { nodes: Array<{ id: string; currentVersionId: string | null }>; versions: unknown[] };
    expect(data.nodes).toHaveLength(3);
    expect(data.nodes.every((n) => n.currentVersionId)).toBe(true);
    expect(data.versions).toHaveLength(3);
  });

  it('相同文件再次上传按项目去重', async () => {
    if (!t) return;
    const buf = await makePng(64, 48, { r: 1, g: 2, b: 3 });
    const a = await upload(owner, buf, 'dup.png');
    const b = await upload(owner, buf, 'dup-copy.png');
    expect(a.json().data.id).toBe(b.json().data.id);
  });

  it('创建带三个参考输入的生图节点，顺序与实际一致（A03）', async () => {
    if (!t) return;
    const res = await command(owner, {
      type: 'node.createWithInputs',
      payload: {
        node: { type: 'generate', x: 600, y: 0, params: { prompt: '概念图', count: 1 } },
        inputs: assetIds.map((sourceId, i) => ({ sourceId, position: i }))
      }
    });
    expect(res.statusCode).toBe(200);
    const changes = res.json().data.changes as Array<{ op: string; edge?: { sourceId: string; position: number } }>;
    genId = (changes[0] as { node: { id: string } }).node.id;
    const edges = changes.filter((c) => c.op === 'edge.upsert').map((c) => c.edge!);
    expect(edges.map((e) => e.sourceId)).toEqual(assetIds);
    expect(edges.map((e) => e.position)).toEqual([0, 1, 2]);
  });

  it('换序后刷新，顺序保持（A03）', async () => {
    if (!t) return;
    const snap = await t.app.inject({ method: 'GET', url: `/api/v1/projects/${projectId}/snapshot`, headers: authHeaders(owner) });
    const edges = (snap.json().data.edges as Array<{ id: string; position: number }>).sort((a, b) => a.position - b.position);
    const reversed = [...edges].reverse().map((e) => e.id);

    const res = await command(owner, { type: 'edge.reorder', payload: { targetId: genId, edgeIds: reversed } });
    expect(res.statusCode).toBe(200);

    const after = await t.app.inject({ method: 'GET', url: `/api/v1/projects/${projectId}/snapshot`, headers: authHeaders(owner) });
    const afterEdges = (after.json().data.edges as Array<{ id: string; position: number }>).sort((a, b) => a.position - b.position);
    expect(afterEdges.map((e) => e.id)).toEqual(reversed);
  });

  it('重排必须提交全量边 ID', async () => {
    if (!t) return;
    const snap = await t.app.inject({ method: 'GET', url: `/api/v1/projects/${projectId}/snapshot`, headers: authHeaders(owner) });
    const edges = snap.json().data.edges as Array<{ id: string }>;
    const res = await command(owner, { type: 'edge.reorder', payload: { targetId: genId, edgeIds: [edges[0]!.id] } });
    expect(res.statusCode).toBe(422);
  });

  it('非法边不落库：自连、环路、重复来源、非图片来源、位置冲突（A03）', async () => {
    if (!t) return;
    const before = await t.ctx.pool.query('select count(*)::int as c from edges where project_id = $1 and deleted_at is null', [projectId]);
    const note = await command(owner, { type: 'node.create', payload: { type: 'note', x: 0, y: 400 } });
    const noteId = note.json().data.changes[0].node.id as string;

    const self = await command(owner, { type: 'edge.connect', payload: { sourceId: genId, targetId: genId } });
    expect(self.statusCode).toBe(422);

    // 环路：生图节点 -> 素材节点不可能（素材不是生图目标），改用第二个生图节点形成环
    const second = await command(owner, { type: 'node.create', payload: { type: 'generate', x: 900, y: 0 } });
    const secondId = second.json().data.changes[0].node.id as string;
    const link = await command(owner, { type: 'edge.connect', payload: { sourceId: genId, targetId: secondId } });
    expect(link.statusCode).toBe(200);
    const cycle = await command(owner, { type: 'edge.connect', payload: { sourceId: secondId, targetId: genId } });
    expect(cycle.statusCode).toBe(422);

    const dup = await command(owner, { type: 'edge.connect', payload: { sourceId: assetIds[0], targetId: genId } });
    expect(dup.statusCode).toBe(422);

    const fromNote = await command(owner, { type: 'edge.connect', payload: { sourceId: noteId, targetId: genId } });
    expect(fromNote.statusCode).toBe(422);

    const toNote = await command(owner, { type: 'edge.connect', payload: { sourceId: assetIds[0], targetId: noteId } });
    expect(toNote.statusCode).toBe(422);

    const conflict = await command(owner, { type: 'edge.connect', payload: { sourceId: assetIds[0], targetId: secondId, position: 0 } });
    expect(conflict.statusCode).toBe(200); // 目标节点无输入，位置 0 可用
    const conflict2 = await command(owner, { type: 'edge.connect', payload: { sourceId: assetIds[1], targetId: secondId, position: 0 } });
    expect(conflict2.statusCode).toBe(200); // 位置冲突时自动顺延到 1
    const snap = await t.app.inject({ method: 'GET', url: `/api/v1/projects/${projectId}/snapshot`, headers: authHeaders(owner) });
    const secondEdges = (snap.json().data.edges as Array<{ targetId: string; position: number }>).filter((e) => e.targetId === secondId);
    // 该节点共有三条输入：上游生图节点一条 + 两条素材，位置冲突时自动顺延
    expect(secondEdges.map((e) => e.position).sort()).toEqual([0, 1, 2]);

    const after = await t.ctx.pool.query('select count(*)::int as c from edges where project_id = $1 and deleted_at is null', [projectId]);
    expect(Number(after.rows[0].c)).toBe(Number(before.rows[0].c) + 3);

    // 非法边确实没有落库
    const illegal = await t.ctx.pool.query<{ c: number }>(
      `select count(*)::int as c from edges e join nodes s on s.id = e.source_id join nodes tg on tg.id = e.target_id
        where e.project_id = $1 and e.deleted_at is null and (s.type = 'note' or tg.type = 'note' or e.source_id = e.target_id)`,
      [projectId]
    );
    expect(Number(illegal.rows[0].c)).toBe(0);
  });

  it('命令幂等：同一 opId 相同载荷返回原结果，载荷不同报冲突', async () => {
    if (!t) return;
    const id = opId();
    const body = { opId: id, projectId, baseSeq: 0, type: 'node.create', payload: { type: 'note', x: 10, y: 10 } };
    const first = await t.app.inject({ method: 'POST', url: `/api/v1/projects/${projectId}/commands`, payload: body, headers: authHeaders(owner) });
    const second = await t.app.inject({ method: 'POST', url: `/api/v1/projects/${projectId}/commands`, payload: body, headers: authHeaders(owner) });
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(second.json().data.deduped).toBe(true);
    expect(second.json().data.seq).toBe(first.json().data.seq);

    const changed = await t.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/commands`,
      payload: { ...body, payload: { type: 'note', x: 99, y: 99 } },
      headers: authHeaders(owner)
    });
    expect(changed.statusCode).toBe(409);

    const receipt = await t.app.inject({ method: 'GET', url: `/api/v1/projects/${projectId}/receipts/${id}`, headers: authHeaders(owner) });
    expect(receipt.json().data.receipt.opId).toBe(id);
  });

  it('修订号不匹配返回 409 与当前修订号', async () => {
    if (!t) return;
    const res = await command(owner, {
      type: 'node.patch',
      payload: { nodeId: genId, name: '过期修改' },
      expectedRevs: { [genId]: 999 }
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().currentRev).toBeDefined();
  });

  it('他人持有租约时写入返回 423（A04 基础）', async () => {
    if (!t) return;
    const lease = await t.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/leases`,
      payload: { nodeIds: [genId], tabId: 'tab-a' },
      headers: authHeaders(owner)
    });
    expect(lease.statusCode).toBe(200);
    const leaseId = lease.json().data.leaseId as string;

    const blocked = await command(other, { type: 'node.patch', payload: { nodeId: genId, name: '乙的修改' } });
    expect(blocked.statusCode).toBe(423);

    const allowed = await command(owner, { type: 'node.patch', payload: { nodeId: genId, name: '甲的修改' }, leaseId });
    expect(allowed.statusCode).toBe(200);

    const release = await t.app.inject({
      method: 'DELETE',
      url: `/api/v1/projects/${projectId}/leases/${leaseId}`,
      headers: authHeaders(owner)
    });
    expect(release.statusCode).toBe(200);

    const after = await command(other, { type: 'node.patch', payload: { nodeId: genId, name: '乙的修改' } });
    expect(after.statusCode).toBe(200);
  });

  it('多节点操作全成或全败', async () => {
    if (!t) return;
    const snap = await t.app.inject({ method: 'GET', url: `/api/v1/projects/${projectId}/snapshot`, headers: authHeaders(owner) });
    const nodes = snap.json().data.nodes as Array<{ id: string; layoutRev: number }>;
    const moves = nodes.slice(0, 2).map((n, i) => ({ nodeId: n.id, x: 100 + i, y: 200 }));
    const res = await command(owner, {
      type: 'node.moveMany',
      payload: { moves },
      expectedRevs: { [nodes[0]!.id]: 999 } // 第一个节点修订号故意错误
    });
    expect(res.statusCode).toBe(409);
    const check = await t.ctx.pool.query('select x, y from nodes where id = $1', [nodes[0]!.id]);
    expect(Number(check.rows[0].x)).not.toBe(100);
  });

  it('事件序号连续且可补拉（A05 基础）', async () => {
    if (!t) return;
    const res = await t.app.inject({ method: 'GET', url: `/api/v1/projects/${projectId}/events?after=0`, headers: authHeaders(owner) });
    expect(res.statusCode).toBe(200);
    const data = res.json().data as { events: Array<{ seq: number }>; headSeq: number };
    const seqs = data.events.map((e) => e.seq);
    expect(seqs).toEqual(seqs.slice().sort((a, b) => a - b));
    expect(new Set(seqs).size).toBe(seqs.length);
    for (let i = 1; i < seqs.length; i++) expect(seqs[i]).toBe(seqs[i - 1]! + 1);
    expect(data.headSeq).toBe(seqs[seqs.length - 1]);
  });

  it('删除为软删除并列出影响，可恢复', async () => {
    if (!t) return;
    const res = await command(owner, { type: 'node.delete', payload: { nodeId: assetIds[2] } });
    expect(res.statusCode).toBe(200);
    const change = res.json().data.changes[0] as { op: string; affected: string[] };
    expect(change.op).toBe('node.delete');
    expect(change.affected).toContain(genId);

    const snap = await t.app.inject({ method: 'GET', url: `/api/v1/projects/${projectId}/snapshot`, headers: authHeaders(owner) });
    expect((snap.json().data.nodes as Array<{ id: string }>).map((n) => n.id)).not.toContain(assetIds[2]);

    const restore = await command(owner, { type: 'node.restore', payload: { nodeId: assetIds[2] } });
    expect(restore.statusCode).toBe(200);
  });

  it('素材替换产生新版本并切换当前版本', async () => {
    if (!t) return;
    const up = await upload(owner, await makePng(80, 80, { r: 9, g: 9, b: 9 }));
    const fileId = up.json().data.id as string;
    const res = await command(owner, { type: 'asset.attach', payload: { nodeId: assetIds[0], fileId } });
    expect(res.statusCode).toBe(200);
    const version = res.json().data.changes[0].version as { number: number; id: string };
    expect(version.number).toBe(2);
    const snap = await t.app.inject({ method: 'GET', url: `/api/v1/projects/${projectId}/snapshot`, headers: authHeaders(owner) });
    const node = (snap.json().data.nodes as Array<{ id: string; currentVersionId: string }>).find((n) => n.id === assetIds[0]);
    expect(node?.currentVersionId).toBe(version.id);

    const list = await t.app.inject({ method: 'GET', url: `/api/v1/nodes/${assetIds[0]}/versions`, headers: authHeaders(owner) });
    expect((list.json().data as Array<{ number: number }>).map((v) => v.number)).toEqual([2, 1]);
  });

  it('切换历史版本只改指针', async () => {
    if (!t) return;
    const list = await t.app.inject({ method: 'GET', url: `/api/v1/nodes/${assetIds[0]}/versions`, headers: authHeaders(owner) });
    const v1 = (list.json().data as Array<{ id: string; number: number }>).find((v) => v.number === 1)!;
    const res = await command(owner, { type: 'version.select', payload: { nodeId: assetIds[0], versionId: v1.id } });
    expect(res.statusCode).toBe(200);
    const snap = await t.app.inject({ method: 'GET', url: `/api/v1/projects/${projectId}/snapshot`, headers: authHeaders(owner) });
    const node = (snap.json().data.nodes as Array<{ id: string; currentVersionId: string }>).find((n) => n.id === assetIds[0]);
    expect(node?.currentVersionId).toBe(v1.id);
  });

  it('A14：EXIF 方向被正确处理，预览与原图可读', async () => {
    if (!t) return;
    // 构造带 EXIF 方向 6（需顺时针旋转 90°）的 JPEG：原始 40x20，方向正确后应为 20x40
    const jpeg = await sharp({ create: { width: 40, height: 20, channels: 3, background: { r: 200, g: 100, b: 50 } } })
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toBuffer();
    const up = await upload(owner, jpeg, 'rot.jpg', 'image/jpeg');
    expect(up.statusCode).toBe(201);
    const file = up.json().data as { id: string; width: number; height: number; mime: string };
    expect(file.width).toBe(20);
    expect(file.height).toBe(40);

    const preview = await t.app.inject({ method: 'GET', url: `/api/v1/files/${file.id}?variant=preview`, headers: authHeaders(owner) });
    expect(preview.statusCode).toBe(200);
    const meta = await sharp(preview.rawPayload).metadata();
    expect(meta.width).toBe(20);
    expect(meta.height).toBe(40);

    const original = await t.app.inject({ method: 'GET', url: `/api/v1/files/${file.id}?variant=original`, headers: authHeaders(owner) });
    expect(original.statusCode).toBe(200);
    expect(Buffer.from(original.rawPayload).byteLength).toBe(jpeg.byteLength);

    const etag = preview.headers.etag;
    const cached = await t.app.inject({
      method: 'GET',
      url: `/api/v1/files/${file.id}?variant=preview`,
      headers: authHeaders(owner, { 'if-none-match': String(etag) })
    });
    expect(cached.statusCode).toBe(304);
  });

  it('A14：超限、错误格式与损坏文件被拒绝且不留有效版本', async () => {
    if (!t) return;
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>', 'utf8');
    const svgRes = await upload(owner, svg, 'x.svg', 'image/svg+xml');
    expect(svgRes.statusCode).toBe(422);

    const broken = await upload(owner, Buffer.from('not-an-image-at-all'), 'x.png', 'image/png');
    expect(broken.statusCode).toBe(422);

    const animated = await sharp({ create: { width: 10, height: 10, channels: 4, background: { r: 1, g: 1, b: 1, alpha: 1 } } })
      .gif()
      .toBuffer()
      .catch(() => null);
    if (animated) {
      const gifRes = await upload(owner, animated, 'x.gif', 'image/gif');
      expect(gifRes.statusCode).toBe(422);
    }

    const before = await t.ctx.pool.query('select count(*)::int as c from versions');
    const huge = await makePng(9000, 9000); // 8100 万像素，超过 4000 万上限
    const hugeRes = await upload(owner, huge, 'huge.png');
    expect(hugeRes.statusCode).toBe(422);
    const after = await t.ctx.pool.query('select count(*)::int as c from versions');
    expect(Number(after.rows[0].c)).toBe(Number(before.rows[0].c));
  });

  it('非成员不能读取文件（A02）', async () => {
    if (!t) return;
    const stranger = await login(t.app, 'ou_m2_stranger');
    const snap = await t.app.inject({ method: 'GET', url: `/api/v1/projects/${projectId}/snapshot`, headers: authHeaders(owner) });
    const fileId = snap.json().data.versions[0].fileId as string;
    const res = await t.app.inject({ method: 'GET', url: `/api/v1/files/${fileId}?variant=thumb`, headers: authHeaders(stranger) });
    expect(res.statusCode).toBe(404);
  });

  it('失效状态随图变化：上游切换版本后下游提示更新', async () => {
    if (!t) return;
    const statuses = await t.app.inject({ method: 'GET', url: `/api/v1/projects/${projectId}/statuses`, headers: authHeaders(owner) });
    expect(statuses.statusCode).toBe(200);
    const list = statuses.json().data as Array<{ nodeId: string; kind: string }>;
    expect(list.find((s) => s.nodeId === genId)).toBeDefined();
  });

  it('导入素材时，节点与图片版本在同一命令中保存', async () => {
    if (!t) return;
    const nodeId = opId();
    const payload = { id: nodeId, type: 'asset', x: 150, y: 900 };
    const missing = await command(owner, {
      type: 'node.create',
      payload: { ...payload, fileId: opId() }
    });
    expect(missing.statusCode).toBe(404);
    const afterFailure = await t.ctx.pool.query('select id from nodes where id = $1', [nodeId]);
    expect(afterFailure.rowCount).toBe(0);

    const uploaded = await upload(owner, await makePng(180, 120), 'clipboard.png');
    expect(uploaded.statusCode).toBe(201);
    const fileId = uploaded.json().data.id as string;
    const request = { opId: opId(), type: 'node.create', payload: { ...payload, fileId } };
    const created = await command(owner, request);
    expect(created.statusCode).toBe(200);
    const changes = created.json().data.changes;
    const version = changes.find((change: { op: string }) => change.op === 'version.created').version;
    const node = changes.find((change: { op: string }) => change.op === 'node.upsert').node;
    expect(node.currentVersionId).toBe(version.id);
    expect(version).toMatchObject({ number: 1, nodeId, fileId });

    const replay = await command(owner, request);
    expect(replay.statusCode).toBe(200);
    const versions = await t.ctx.pool.query('select id from versions where node_id = $1', [nodeId]);
    expect(versions.rows).toEqual([{ id: version.id }]);
  });

  it('生图输入默认最多五张，节点可以设置更低的上限', async () => {
    if (!t) return;
    const sources: Array<{ sourceId: string }> = [];
    for (let index = 0; index < 6; index += 1) {
      const id = opId();
      const asset = await command(owner, { type: 'node.create', payload: { id, type: 'asset', x: 0, y: index * 240 } });
      expect(asset.statusCode).toBe(200);
      sources.push({ sourceId: id });
    }
    const targetId = opId();
    const node = { id: targetId, type: 'generate', x: 350, y: 0 };
    const tooMany = await command(owner, { type: 'node.createWithInputs', payload: { node, inputs: sources } });
    expect(tooMany.statusCode).toBe(422);
    const created = await command(owner, { type: 'node.createWithInputs', payload: { node, inputs: sources.slice(0, 5) } });
    expect(created.statusCode).toBe(200);
    const extra = await command(owner, { type: 'edge.connect', payload: { ...sources[5], targetId } });
    expect(extra.statusCode).toBe(422);
    const smaller = await command(owner, { type: 'node.patch', payload: { nodeId: targetId, params: { referenceLimit: 4 } } });
    expect(smaller.statusCode).toBe(422);

    const limitedId = opId();
    const limited = await command(owner, {
      type: 'node.createWithInputs',
      payload: { node: { ...node, id: limitedId, params: { referenceLimit: 2 } }, inputs: sources.slice(0, 2) }
    });
    expect(limited.statusCode).toBe(200);
    const limitHit = await command(owner, { type: 'edge.connect', payload: { ...sources[2], targetId: limitedId } });
    expect(limitHit.statusCode).toBe(422);
    const expanded = await command(owner, { type: 'node.patch', payload: { nodeId: limitedId, params: { referenceLimit: 3 } } });
    expect(expanded.statusCode).toBe(200);
    const connected = await command(owner, { type: 'edge.connect', payload: { ...sources[2], targetId: limitedId } });
    expect(connected.statusCode).toBe(200);
  });
});
