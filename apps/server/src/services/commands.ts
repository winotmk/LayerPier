import { randomUUID } from 'node:crypto';
import type { CommandEnvelope, CommandResult, CommandType, GenerateParams, ModelCapabilities, NodeDTO, NodeEdit } from '@aiw/contracts';
import { CommandEnvelopeSchema, CommandPayloadSchemas, GenerateParamsSchema, NoteParamsSchema } from '@aiw/contracts';
import { err, getReferenceImageLimit, incompatibleFields, mergeParams, downstreamNodes, validateConnect, validateReorder, type GraphEdge, type GraphNode } from '@aiw/domain';
import type { AppContext } from '../context.js';
import { digest } from '../crypto.js';
import { parse, type AuthContext } from '../http.js';
import { MODEL_SELECT, type ModelRow } from './catalog.js';
import { loadVersion, mapEdge, mapNode, type Queryable } from './mappers.js';

const EVENT_KIND: Record<CommandType, string> = {
  'node.create': 'node.created',
  'node.createWithInputs': 'node.created',
  'node.patch': 'node.patched',
  'node.edit': 'node.patched',
  'node.moveMany': 'node.moved',
  'node.delete': 'node.deleted',
  'node.restore': 'node.restored',
  'node.restoreConfig': 'node.patched',
  'asset.attach': 'version.created',
  'edge.connect': 'edge.created',
  'edge.reorder': 'edge.reordered',
  'edge.setMode': 'edge.modeChanged',
  'edge.remove': 'edge.removed',
  'version.select': 'version.selected',
  'version.delete': 'version.deleted',
  'project.rename': 'project.renamed'
};

const DEFAULT_NAME: Record<string, string> = { asset: '素材', generate: '生图', note: '便签' };

export interface CommandChange {
  op: string;
  [key: string]: unknown;
}

async function loadGraph(q: Queryable, projectId: string): Promise<{ nodes: GraphNode[]; edges: GraphEdge[]; nodeRows: Map<string, any>; edgeRows: Map<string, any> }> {
  const [n, e] = await Promise.all([
    q.query('select * from nodes where project_id = $1', [projectId]),
    q.query('select * from edges where project_id = $1', [projectId])
  ]);
  return {
    nodes: n.rows.map((r) => ({ id: r.id, type: r.type, deletedAt: r.deleted_at, currentVersionId: r.current_version_id })),
    edges: e.rows.map((r) => ({
      id: r.id,
      sourceId: r.source_id,
      targetId: r.target_id,
      position: Number(r.position),
      mode: r.mode,
      pinnedVersionId: r.pinned_version_id,
      deletedAt: r.deleted_at
    })),
    nodeRows: new Map(n.rows.map((r) => [r.id, r])),
    edgeRows: new Map(e.rows.map((r) => [r.id, r]))
  };
}

async function getNodeRow(q: Queryable, projectId: string, nodeId: string, includeDeleted = false): Promise<any> {
  const res = await q.query('select * from nodes where id = $1 and project_id = $2', [nodeId, projectId]);
  const row = res.rows[0];
  if (!row) throw err.notFound('节点不存在');
  if (row.deleted_at && !includeDeleted) throw err.notFound('节点已删除');
  return row;
}

async function getEdgeRow(q: Queryable, projectId: string, edgeId: string): Promise<any> {
  const res = await q.query('select * from edges where id = $1 and project_id = $2', [edgeId, projectId]);
  const row = res.rows[0];
  if (!row || row.deleted_at) throw err.notFound('连线不存在');
  return row;
}

async function nodeDTO(q: Queryable, nodeId: string): Promise<NodeDTO> {
  const res = await q.query('select * from nodes where id = $1', [nodeId]);
  return mapNode(res.rows[0]);
}

/** 租约冲突检查：他人持有或我的租约已失效时返回 423。 */
async function assertLeaseFree(q: Queryable, nodeId: string, auth: AuthContext, leaseId?: string): Promise<void> {
  const res = await q.query('select * from node_leases where node_id = $1', [nodeId]);
  const row = res.rows[0];
  if (!row) return;
  if (new Date(row.expires_at).getTime() <= Date.now()) {
    await q.query('delete from node_leases where node_id = $1 and expires_at <= now()', [nodeId]);
    return;
  }
  if (row.user_id === auth.userId && (!leaseId || row.lease_id === leaseId)) return;
  const holder = await q.query<{ display_name: string }>('select display_name from users where id = $1', [row.user_id]);
  throw err.locked(`节点正由 ${holder.rows[0]?.display_name ?? '其他成员'} 编辑`, {
    details: { nodeId, holderId: row.user_id, holderName: holder.rows[0]?.display_name, expiresAt: row.expires_at }
  });
}

function assertExpectedRev(expected: Record<string, number> | undefined, objectId: string, current: number, kind: string): void {
  const want = expected?.[objectId];
  if (want === undefined) return;
  if (want !== current) {
    throw err.conflict('对象已被他人修改', { currentRev: { [objectId]: current }, details: { objectId, kind } });
  }
}

function normalizeNodeParams(type: string, params: Record<string, unknown> | undefined): Record<string, unknown> {
  if (type === 'generate') return parse(GenerateParamsSchema, params ?? {}) as unknown as Record<string, unknown>;
  if (type === 'note') return parse(NoteParamsSchema, params ?? {}) as unknown as Record<string, unknown>;
  return {};
}

async function modelCapabilities(q: Queryable, modelId: string | null | undefined): Promise<ModelCapabilities | undefined> {
  if (!modelId) return undefined;
  const res = await q.query<ModelRow>(`${MODEL_SELECT} where m.id = $1`, [modelId]);
  const model = res.rows[0];
  if (!model) throw err.unprocessable('所选模型不存在');
  return model.capabilities;
}

function assertModelCompatible(caps: ModelCapabilities | undefined, params: GenerateParams, inputCount: number): void {
  if (!caps) return;
  const issues = incompatibleFields(params, caps, inputCount);
  if (issues.length) {
    throw err.unprocessable('当前参数与所选模型不兼容，请先修正', { fieldErrors: issues });
  }
}

function assertReferenceCount(limit: number, count: number): void {
  if (count <= limit) return;
  throw err.unprocessable(limit ? `该生图节点最多可连接 ${limit} 张参考图` : '所选模型不支持参考图');
}

async function inputCountOf(q: Queryable, nodeId: string): Promise<number> {
  const res = await q.query<{ c: string }>('select count(*)::text as c from edges where target_id = $1 and deleted_at is null', [nodeId]);
  return Number(res.rows[0]?.c ?? 0);
}

async function attachAssetFile(q: Queryable, projectId: string, auth: AuthContext, nodeId: string, fileId: string) {
  const file = await q.query('select state from files where id = $1 and project_id = $2', [fileId, projectId]);
  if (!file.rows[0]) throw err.notFound('文件不存在或不属于该项目');
  if (file.rows[0].state === 'orphaned') throw err.unprocessable('该文件已失效，请重新上传');

  const versionId = randomUUID();
  await q.query("update files set state = 'ready' where id = $1", [fileId]);
  await q.query(
    `insert into versions (id, node_id, project_id, number, file_id, creator_id)
     select $1, id, project_id, next_version, $3, $4 from nodes where id = $2`,
    [versionId, nodeId, fileId, auth.userId]
  );
  await q.query(
    `update nodes set current_version_id = $2, next_version = next_version + 1,
                      output_rev = output_rev + 1, updated_at = now()
      where id = $1`,
    [nodeId, versionId]
  );
  return { op: 'version.created', version: await loadVersion(q, versionId) };
}

async function saveNodeFields(q: Queryable, row: any, edit: NodeEdit, replaceParams = false) {
  const raw = replaceParams ? edit.params : mergeParams(row.params, edit.params);
  const params = normalizeNodeParams(row.type, raw);
  const modelId = edit.modelId === undefined ? row.model_id : edit.modelId;
  if (row.type === 'generate') {
    const count = await inputCountOf(q, row.id);
    const limit = getReferenceImageLimit(params as GenerateParams);
    if (limit < getReferenceImageLimit(row.params)) assertReferenceCount(limit, count);
    assertModelCompatible(await modelCapabilities(q, modelId), params as GenerateParams, count);
  }
  const updated = await q.query(
    `update nodes set name = coalesce($2, name), params = $3, model_id = $4,
                      content_rev = content_rev + 1, updated_at = now()
      where id = $1 returning *`,
    [row.id, edit.name ?? null, JSON.stringify(params), modelId]
  );
  return { op: 'node.upsert', node: mapNode(updated.rows[0]) };
}

async function assertActiveVersion(q: Queryable, sourceId: string, versionId: string | null | undefined) {
  if (!versionId) throw err.unprocessable('固定引用必须指定版本');
  const v = await q.query('select id from versions where id = $1 and node_id = $2 and deleted_at is null', [versionId, sourceId]);
  if (!v.rows[0]) throw err.unprocessable('固定版本已删除或不属于来源节点');
}

async function applyCommand(
  q: Queryable,
  projectId: string,
  auth: AuthContext,
  type: CommandType,
  payload: any,
  expectedRevs: Record<string, number> | undefined,
  leaseId: string | undefined
): Promise<{ changes: CommandChange[]; warnings: string[] }> {
  const changes: CommandChange[] = [];
  const warnings: string[] = [];

  switch (type) {
    case 'node.create': {
      const id = payload.id ?? randomUUID();
      const params = normalizeNodeParams(payload.type, payload.params);
      if (payload.type === 'generate') {
        assertModelCompatible(await modelCapabilities(q, payload.modelId), params as GenerateParams, 0);
      }
      await q.query(
        `insert into nodes (id, project_id, type, name, x, y, params, model_id)
         values ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [id, projectId, payload.type, payload.name ?? DEFAULT_NAME[payload.type], payload.x, payload.y, JSON.stringify(params), payload.modelId ?? null]
      );
      if (payload.fileId) changes.push(await attachAssetFile(q, projectId, auth, id, payload.fileId));
      changes.push({ op: 'node.upsert', node: await nodeDTO(q, id) });
      break;
    }

    case 'node.createWithInputs': {
      const node = payload.node;
      const id = node.id ?? randomUUID();
      const params = normalizeNodeParams(node.type, node.params);
      if (node.type !== 'generate') throw err.unprocessable('只有生图节点可以带参考输入创建');
      const graph = await loadGraph(q, projectId);
      const inputs = payload.inputs as Array<{ sourceId: string; position?: number; mode?: 'follow' | 'pinned'; pinnedVersionId?: string | null }>;
      const caps = await modelCapabilities(q, node.modelId);
      assertReferenceCount(getReferenceImageLimit(params as GenerateParams, caps), inputs.length);
      assertModelCompatible(caps, params as GenerateParams, inputs.length);

      await q.query(
        `insert into nodes (id, project_id, type, name, x, y, params, model_id)
         values ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [id, projectId, node.type, node.name ?? DEFAULT_NAME[node.type], node.x, node.y, JSON.stringify(params), node.modelId ?? null]
      );
      graph.nodes.push({ id, type: node.type, deletedAt: null, currentVersionId: null });

      const used = new Set<number>();
      for (const input of inputs) {
        const { position } = validateConnect({
          nodes: graph.nodes,
          edges: graph.edges,
          sourceId: input.sourceId,
          targetId: id,
          position: input.position,
          mode: input.mode,
          pinnedVersionId: input.pinnedVersionId
        });
        if (input.mode === 'pinned') await assertActiveVersion(q, input.sourceId, input.pinnedVersionId);
        if (used.has(position)) throw err.unprocessable('输入位置冲突');
        used.add(position);
        const edgeId = randomUUID();
        await q.query(
          `insert into edges (id, project_id, source_id, target_id, position, mode, pinned_version_id)
           values ($1,$2,$3,$4,$5,$6,$7)`,
          [edgeId, projectId, input.sourceId, id, position, input.mode ?? 'follow', input.pinnedVersionId ?? null]
        );
        const edgeRow = await q.query('select * from edges where id = $1', [edgeId]);
        graph.edges.push({
          id: edgeId,
          sourceId: input.sourceId,
          targetId: id,
          position,
          mode: input.mode ?? 'follow',
          pinnedVersionId: input.pinnedVersionId ?? null,
          deletedAt: null
        });
        changes.push({ op: 'edge.upsert', edge: mapEdge(edgeRow.rows[0]) });
      }
      changes.unshift({ op: 'node.upsert', node: await nodeDTO(q, id) });
      break;
    }

    case 'node.patch': {
      const row = await getNodeRow(q, projectId, payload.nodeId);
      await assertLeaseFree(q, payload.nodeId, auth, leaseId);
      assertExpectedRev(expectedRevs, payload.nodeId, Number(row.content_rev), 'contentRev');

      changes.push(await saveNodeFields(q, row, payload, payload.params !== undefined));
      break;
    }

    case 'node.edit': {
      // 项目行锁保证读到最新字段。多选编辑在同一事务中全部通过才提交。
      const edits: NodeEdit[] = payload.edits;
      if (new Set(edits.map((edit) => edit.nodeId)).size !== edits.length) throw err.unprocessable('选区中有重复节点');
      let type: string | undefined;
      for (const edit of edits) {
        const row = await getNodeRow(q, projectId, edit.nodeId);
        if (type && type !== row.type) throw err.unprocessable('只能批量编辑同类型节点');
        type = row.type;
        if (row.type !== 'generate' && edit.modelId !== undefined) throw err.unprocessable('只有生图节点可以设置模型');
        if (row.type === 'asset' && edit.params) throw err.unprocessable('素材节点没有可编辑参数');
        assertExpectedRev(expectedRevs, row.id, Number(row.content_rev), 'contentRev');
        changes.push(await saveNodeFields(q, row, edit));
      }
      break;
    }

    case 'node.moveMany': {
      // 位置与参数独立；普通拖动按松手顺序提交，撤销仍可指定布局修订号。
      for (const { nodeId } of payload.moves) {
        const row = await getNodeRow(q, projectId, nodeId);
        assertExpectedRev(expectedRevs, nodeId, Number(row.layout_rev), 'layoutRev');
      }
      for (const m of payload.moves as Array<{ nodeId: string; x: number; y: number }>) {
        await q.query(
          'update nodes set x = $2, y = $3, layout_rev = layout_rev + 1, updated_at = now() where id = $1',
          [m.nodeId, m.x, m.y]
        );
        const res = await q.query('select id, x, y, layout_rev from nodes where id = $1', [m.nodeId]);
        changes.push({ op: 'node.moved', id: m.nodeId, x: Number(res.rows[0].x), y: Number(res.rows[0].y), layoutRev: Number(res.rows[0].layout_rev) });
      }
      break;
    }

    case 'node.delete': {
      const row = await getNodeRow(q, projectId, payload.nodeId);
      await assertLeaseFree(q, payload.nodeId, auth, leaseId);
      assertExpectedRev(expectedRevs, payload.nodeId, Number(row.content_rev), 'contentRev');

      const graph = await loadGraph(q, projectId);
      const affected = downstreamNodes(payload.nodeId, graph.edges);
      for (const targetId of affected) {
        const lease = await q.query('select * from node_leases where node_id = $1 and expires_at > now()', [targetId]);
        const held = lease.rows[0];
        if (held && held.user_id !== auth.userId) {
          throw err.locked('下游节点正由他人编辑，删除被拒绝', { details: { nodeId: targetId, holderId: held.user_id } });
        }
      }

      const edgeRes = await q.query<{ id: string; target_id: string }>(
        'update edges set deleted_at = now(), rev = rev + 1 where (source_id = $1 or target_id = $1) and deleted_at is null returning id, target_id',
        [payload.nodeId]
      );
      for (const e of edgeRes.rows) changes.push({ op: 'edge.delete', id: e.id });

      // 压缩受影响目标的位置，保持 0..n-1 连续
      const affectedTargets = [...new Set(edgeRes.rows.map((e) => e.target_id as string))].filter((id) => id !== payload.nodeId);
      for (const targetId of affectedTargets) {
        const rest = await q.query<{ id: string }>(
          'select id from edges where target_id = $1 and deleted_at is null order by position',
          [targetId]
        );
        for (let i = 0; i < rest.rows.length; i++) {
          await q.query('update edges set position = $2 where id = $1', [rest.rows[i]!.id, -1000 - i]);
        }
        for (let i = 0; i < rest.rows.length; i++) {
          await q.query('update edges set position = $2, rev = rev + 1 where id = $1', [rest.rows[i]!.id, i]);
          const edgeRow = await q.query('select * from edges where id = $1', [rest.rows[i]!.id]);
          changes.push({ op: 'edge.upsert', edge: mapEdge(edgeRow.rows[0]) });
        }
        await q.query('update nodes set content_rev = content_rev + 1, updated_at = now() where id = $1', [targetId]);
        changes.push({ op: 'node.upsert', node: await nodeDTO(q, targetId) });
      }
      await q.query('update nodes set deleted_at = now(), content_rev = content_rev + 1, updated_at = now() where id = $1', [payload.nodeId]);
      await q.query('delete from node_leases where node_id = $1', [payload.nodeId]);
      changes.unshift({ op: 'node.delete', id: payload.nodeId, affected });
      break;
    }

    case 'node.restore': {
      const row = await getNodeRow(q, projectId, payload.nodeId, true);
      if (!row.deleted_at) throw err.unprocessable('节点未被删除');
      await q.query('update nodes set deleted_at = null, content_rev = content_rev + 1, updated_at = now() where id = $1', [payload.nodeId]);
      changes.push({ op: 'node.upsert', node: await nodeDTO(q, payload.nodeId) });
      break;
    }

    case 'node.restoreConfig': {
      const row = await getNodeRow(q, projectId, payload.nodeId);
      if (row.type !== 'generate') throw err.unprocessable('只有生图节点可以恢复配置');
      await assertLeaseFree(q, payload.nodeId, auth, leaseId);
      assertExpectedRev(expectedRevs, payload.nodeId, Number(row.content_rev), 'contentRev');

      const version = await loadVersion(q, payload.versionId);
      if (!version || version.nodeId !== payload.nodeId) throw err.notFound('版本不属于该节点');
      const cfg = version.configSnapshot;
      if (!cfg) throw err.unprocessable('该版本没有可恢复的生成配置');

      const params: Record<string, unknown> = {
        prompt: cfg.prompt,
        count: cfg.count
      };
      if (cfg.negativePrompt !== undefined) params.negativePrompt = cfg.negativePrompt;
      if (cfg.size !== undefined) params.size = cfg.size;
      if (cfg.quality !== undefined) params.quality = cfg.quality;
      if (cfg.seed !== undefined) params.seed = cfg.seed;
      if (cfg.transparent !== undefined) params.transparent = cfg.transparent;
      if (row.params?.referenceLimit !== undefined) params.referenceLimit = row.params.referenceLimit;

      let modelId: string | null = row.model_id;
      const modelRes = await q.query<{ id: string }>('select id from models where current_revision = $1', [cfg.modelRevisionId]);
      if (modelRes.rows[0]) modelId = modelRes.rows[0].id;
      else warnings.push('历史配置使用的模型修订已不可用，保留当前模型');

      if (payload.withInputs) {
        const graph = await loadGraph(q, projectId);
        const edges = graph.edges.filter((e) => e.targetId === payload.nodeId && e.deletedAt === null);
        const positions = new Set([...edges.map((edge) => edge.position), ...version.inputs.map((input) => input.position)]);
        if (positions.size > edges.length) {
          const caps = await modelCapabilities(q, modelId);
          assertReferenceCount(getReferenceImageLimit(params as GenerateParams, caps), positions.size);
        }
        for (const input of version.inputs) {
          await assertActiveVersion(q, input.sourceNodeId, input.sourceVersionId);
          const existing = edges.find((e) => e.position === input.position);
          const srcNode = graph.nodeRows.get(input.sourceNodeId);
          if (!srcNode || srcNode.deleted_at) {
            throw err.unprocessable('历史来源节点已删除，请先恢复节点或从保留的历史图片创建新素材', {
              details: { sourceNodeId: input.sourceNodeId }
            });
          }
          if (existing) {
            await q.query(
              `update edges set mode = 'pinned', pinned_version_id = $2, rev = rev + 1, updated_at = now() where id = $1`,
              [existing.id, input.sourceVersionId]
            );
            const edgeRow = await q.query('select * from edges where id = $1', [existing.id]);
            changes.push({ op: 'edge.upsert', edge: mapEdge(edgeRow.rows[0]) });
          } else {
            const edgeId = randomUUID();
            await q.query(
              `insert into edges (id, project_id, source_id, target_id, position, mode, pinned_version_id)
               values ($1,$2,$3,$4,$5,'pinned',$6)`,
              [edgeId, projectId, input.sourceNodeId, payload.nodeId, input.position, input.sourceVersionId]
            );
            const edgeRow = await q.query('select * from edges where id = $1', [edgeId]);
            changes.push({ op: 'edge.upsert', edge: mapEdge(edgeRow.rows[0]) });
          }
        }
      }

      await q.query(
        `update nodes set params = $2, model_id = $3, content_rev = content_rev + 1, updated_at = now() where id = $1`,
        [payload.nodeId, JSON.stringify(params), modelId]
      );
      changes.push({ op: 'node.upsert', node: await nodeDTO(q, payload.nodeId) });
      break;
    }

    case 'asset.attach': {
      const row = await getNodeRow(q, projectId, payload.nodeId);
      if (row.type !== 'asset') throw err.unprocessable('只有素材节点可以绑定上传文件');
      await assertLeaseFree(q, payload.nodeId, auth, leaseId);

      changes.push(await attachAssetFile(q, projectId, auth, payload.nodeId, payload.fileId));
      changes.push({ op: 'node.upsert', node: await nodeDTO(q, payload.nodeId) });
      break;
    }

    case 'edge.connect': {
      const graph = await loadGraph(q, projectId);
      const { position } = validateConnect({
        nodes: graph.nodes,
        edges: graph.edges,
        sourceId: payload.sourceId,
        targetId: payload.targetId,
        position: payload.position,
        mode: payload.mode,
        pinnedVersionId: payload.pinnedVersionId
      });
      const target = await getNodeRow(q, projectId, payload.targetId);
      await assertLeaseFree(q, payload.targetId, auth, leaseId);
      assertExpectedRev(expectedRevs, payload.targetId, Number(target.content_rev), 'contentRev');
      const count = graph.edges.filter((edge) => edge.targetId === payload.targetId && edge.deletedAt === null).length;
      const caps = await modelCapabilities(q, target.model_id);
      assertReferenceCount(getReferenceImageLimit(target.params ?? {}, caps), count + 1);

      if (payload.mode === 'pinned') await assertActiveVersion(q, payload.sourceId, payload.pinnedVersionId);

      const edgeId = payload.id ?? randomUUID();
      await q.query(
        `insert into edges (id, project_id, source_id, target_id, position, mode, pinned_version_id)
         values ($1,$2,$3,$4,$5,$6,$7)`,
        [edgeId, projectId, payload.sourceId, payload.targetId, position, payload.mode ?? 'follow', payload.pinnedVersionId ?? null]
      );
      await q.query('update nodes set content_rev = content_rev + 1, updated_at = now() where id = $1', [payload.targetId]);
      const edgeRow = await q.query('select * from edges where id = $1', [edgeId]);
      changes.push({ op: 'edge.upsert', edge: mapEdge(edgeRow.rows[0]) });
      changes.push({ op: 'node.upsert', node: await nodeDTO(q, payload.targetId) });
      break;
    }

    case 'edge.reorder': {
      const target = await getNodeRow(q, projectId, payload.targetId);
      await assertLeaseFree(q, payload.targetId, auth, leaseId);
      assertExpectedRev(expectedRevs, payload.targetId, Number(target.content_rev), 'contentRev');

      const res = await q.query('select * from edges where target_id = $1 and deleted_at is null', [payload.targetId]);
      const live: GraphEdge[] = res.rows.map((r) => ({
        id: r.id,
        sourceId: r.source_id,
        targetId: r.target_id,
        position: Number(r.position),
        mode: r.mode,
        pinnedVersionId: r.pinned_version_id,
        deletedAt: null
      }));
      const ordered = validateReorder(live, payload.edgeIds);

      // 两段式更新避免唯一索引在交换位置时冲突
      for (let i = 0; i < ordered.length; i++) {
        await q.query('update edges set position = $2 where id = $1', [ordered[i]!.id, -1000 - i]);
      }
      for (let i = 0; i < ordered.length; i++) {
        await q.query('update edges set position = $2, rev = rev + 1, updated_at = now() where id = $1', [ordered[i]!.id, i]);
        const edgeRow = await q.query('select * from edges where id = $1', [ordered[i]!.id]);
        changes.push({ op: 'edge.upsert', edge: mapEdge(edgeRow.rows[0]) });
      }
      await q.query('update nodes set content_rev = content_rev + 1, updated_at = now() where id = $1', [payload.targetId]);
      changes.push({ op: 'node.upsert', node: await nodeDTO(q, payload.targetId) });
      break;
    }

    case 'edge.setMode': {
      const edge = await getEdgeRow(q, projectId, payload.edgeId);
      await assertLeaseFree(q, edge.target_id, auth, leaseId);
      assertExpectedRev(expectedRevs, payload.edgeId, Number(edge.rev), 'rev');

      let pinned: string | null = null;
      if (payload.mode === 'pinned') {
        pinned = payload.pinnedVersionId ?? null;
        await assertActiveVersion(q, edge.source_id, pinned);
      }
      await q.query(
        'update edges set mode = $2, pinned_version_id = $3, rev = rev + 1, updated_at = now() where id = $1',
        [payload.edgeId, payload.mode, pinned]
      );
      await q.query('update nodes set content_rev = content_rev + 1, updated_at = now() where id = $1', [edge.target_id]);
      const edgeRow = await q.query('select * from edges where id = $1', [payload.edgeId]);
      changes.push({ op: 'edge.upsert', edge: mapEdge(edgeRow.rows[0]) });
      changes.push({ op: 'node.upsert', node: await nodeDTO(q, edge.target_id) });
      break;
    }

    case 'edge.remove': {
      const edge = await getEdgeRow(q, projectId, payload.edgeId);
      await assertLeaseFree(q, edge.target_id, auth, leaseId);
      assertExpectedRev(expectedRevs, payload.edgeId, Number(edge.rev), 'rev');

      await q.query('update edges set deleted_at = now(), rev = rev + 1 where id = $1', [payload.edgeId]);
      changes.push({ op: 'edge.delete', id: payload.edgeId });

      // 重新压实剩余位置，保持 0..n-1 连续
      const rest = await q.query('select id from edges where target_id = $1 and deleted_at is null order by position', [edge.target_id]);
      for (let i = 0; i < rest.rows.length; i++) {
        await q.query('update edges set position = $2 where id = $1', [rest.rows[i].id, -1000 - i]);
      }
      for (let i = 0; i < rest.rows.length; i++) {
        await q.query('update edges set position = $2, rev = rev + 1 where id = $1', [rest.rows[i].id, i]);
        const edgeRow = await q.query('select * from edges where id = $1', [rest.rows[i].id]);
        changes.push({ op: 'edge.upsert', edge: mapEdge(edgeRow.rows[0]) });
      }
      await q.query('update nodes set content_rev = content_rev + 1, updated_at = now() where id = $1', [edge.target_id]);
      changes.push({ op: 'node.upsert', node: await nodeDTO(q, edge.target_id) });
      break;
    }

    case 'version.select':
    case 'version.delete': {
      const { nodeId, versionId } = payload;
      const row = await getNodeRow(q, projectId, nodeId);
      const version = await loadVersion(q, versionId);
      if (!version || version.nodeId !== nodeId) throw err.notFound('版本已删除或不属于该节点');
      let selected: typeof version | null = version;
      if (type === 'version.delete') {
        const pinned = await q.query(
          'select id from edges where pinned_version_id = $1 and deleted_at is null limit 1', [versionId]
        );
        if (pinned.rows.length) throw err.unprocessable('下游已固定此版本，请先在参考图中取消固定');
        await q.query('update versions set deleted_at = now() where id = $1', [versionId]);
        await q.query('update projects set cover_version_id = null where id = $1 and cover_version_id = $2', [projectId, versionId]);
        changes.push({ op: 'version.deleted', nodeId, versionId });
        if (row.current_version_id !== versionId) break;
        const next = await q.query(
          'select id from versions where node_id = $1 and deleted_at is null order by number desc limit 1', [nodeId]
        );
        selected = next.rows[0] ? await loadVersion(q, next.rows[0].id) : null;
      }
      await q.query(
        'update nodes set current_version_id = $2, output_rev = output_rev + 1, updated_at = now() where id = $1',
        [nodeId, selected?.id ?? null]
      );
      // 初始快照仅包含当前和固定的图片，切回旧版本时同步完整图片信息。
      changes.push({ op: 'version.selected', nodeId, versionId: selected?.id ?? null, version: selected });
      changes.push({ op: 'node.upsert', node: await nodeDTO(q, nodeId) });
      break;
    }

    case 'project.rename': {
      await q.query('update projects set title = $2, updated_at = now() where id = $1', [projectId, payload.title]);
      changes.push({ op: 'project.renamed', title: payload.title });
      break;
    }

    default:
      throw err.unprocessable('未知命令');
  }

  return { changes, warnings };
}

/**
 * 命令提交：短事务锁定项目行，检查权限、opId 与目标修订号，验证图规则，
 * 写变更、递增项目 seq、写事件与回执，提交后才返回。
 */
export async function submitCommand(
  ctx: AppContext,
  auth: AuthContext,
  projectId: string,
  raw: unknown
): Promise<CommandResult> {
  const envelope: CommandEnvelope = parse(CommandEnvelopeSchema, raw);
  if (envelope.projectId !== projectId) throw err.unprocessable('命令中的项目与路径不一致');
  const payload = parse(CommandPayloadSchemas[envelope.type] as any, envelope.payload) as any;
  const payloadHash = digest(JSON.stringify({ type: envelope.type, payload: envelope.payload, expectedRevs: envelope.expectedRevs ?? null }));

  const client = await ctx.pool.connect();
  let result: CommandResult;
  try {
    await client.query('begin');
    const projRes = await client.query<any>('select * from projects where id = $1 for update', [projectId]);
    const project = projRes.rows[0];
    if (!project) throw err.notFound('项目不存在或不可见');

    const memberRes = await client.query<{ role: string }>(
      'select role from project_members where project_id = $1 and user_id = $2',
      [projectId, auth.userId]
    );
    const role = project.owner_id === auth.userId ? 'owner' : (memberRes.rows[0]?.role ?? null);
    if (!role) throw err.notFound('项目不存在或不可见');
    if (role === 'viewer') throw err.forbidden('查看者不能修改画布');
    if (project.deleted_at) throw err.conflict('项目在回收站中，无法编辑');
    if (project.archived_at) throw err.conflict('项目已归档，处于只读状态');
    if (envelope.type === 'project.rename' && role !== 'owner') throw err.forbidden('仅项目所有者可以改名');

    const receiptRes = await client.query<{ payload_hash: string; result: CommandResult }>(
      'select payload_hash, result from command_receipts where actor_id = $1 and op_id = $2',
      [auth.userId, envelope.opId]
    );
    const receipt = receiptRes.rows[0];
    if (receipt) {
      if (receipt.payload_hash !== payloadHash) {
        throw err.conflict('同一 opId 的载荷与之前提交的不一致');
      }
      await client.query('commit');
      return { ...receipt.result, deduped: true };
    }

    const { changes, warnings } = await applyCommand(client, projectId, auth, envelope.type, payload, envelope.expectedRevs, envelope.leaseId);

    const seqRes = await client.query<{ head_seq: string }>(
      'update projects set head_seq = head_seq + 1, updated_at = now() where id = $1 returning head_seq',
      [projectId]
    );
    const seq = Number(seqRes.rows[0]!.head_seq);
    const kind = EVENT_KIND[envelope.type];
    const eventPayload = { changes, warnings };
    const evRes = await client.query<{ created_at: Date }>(
      `insert into project_events (project_id, seq, op_id, actor_id, kind, payload)
       values ($1,$2,$3,$4,$5,$6) returning created_at`,
      [projectId, seq, envelope.opId, auth.userId, kind, JSON.stringify(eventPayload)]
    );

    result = { opId: envelope.opId, seq, changes, headSeq: seq, deduped: false, warnings: warnings.length ? warnings : undefined } as CommandResult;

    await client.query(
      `insert into command_receipts (actor_id, op_id, project_id, payload_hash, result)
       values ($1,$2,$3,$4,$5)`,
      [auth.userId, envelope.opId, projectId, payloadHash, JSON.stringify(result)]
    );
    await client.query('commit');

    ctx.hub.broadcastRaw(projectId, {
      projectId,
      seq,
      opId: envelope.opId,
      actorId: auth.userId,
      kind,
      payload: eventPayload,
      createdAt: evRes.rows[0]!.created_at.toISOString()
    });
  } catch (e) {
    await client.query('rollback').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }

  return result;
}

export async function getReceipt(ctx: AppContext, auth: AuthContext, projectId: string, opId: string): Promise<CommandResult | null> {
  const res = await ctx.pool.query<{ result: CommandResult }>(
    'select result from command_receipts where actor_id = $1 and op_id = $2 and project_id = $3',
    [auth.userId, opId, projectId]
  );
  return res.rows[0]?.result ?? null;
}

export async function listEvents(
  ctx: AppContext,
  auth: AuthContext,
  projectId: string,
  after: number,
  limit = 200
): Promise<{ events: any[]; headSeq: number; resetRequired: boolean }> {
  const access = await ctx.pool.query<{ head_seq: string; owner_id: string; member_role: string | null }>(
    `select p.head_seq, p.owner_id, pm.role as member_role from projects p
       left join project_members pm on pm.project_id = p.id and pm.user_id = $2
      where p.id = $1`,
    [projectId, auth.userId]
  );
  const row = access.rows[0];
  if (!row) throw err.notFound('项目不存在或不可见');
  if (row.owner_id !== auth.userId && !row.member_role) throw err.notFound('项目不存在或不可见');
  const headSeq = Number(row.head_seq);

  const oldest = await ctx.pool.query<{ min_seq: string | null }>(
    'select min(seq)::text as min_seq from project_events where project_id = $1',
    [projectId]
  );
  const minSeq = oldest.rows[0]?.min_seq ? Number(oldest.rows[0].min_seq) : null;

  // 事件保留 30 天；落后过多或已被清理时要求重置快照
  if (minSeq !== null && after < minSeq - 1) {
    return { events: [], headSeq, resetRequired: true };
  }
  if (minSeq === null && after < headSeq) {
    return { events: [], headSeq, resetRequired: true };
  }

  const res = await ctx.pool.query<any>(
    `select project_id, seq, op_id, actor_id, kind, payload, created_at
       from project_events where project_id = $1 and seq > $2 order by seq limit $3`,
    [projectId, after, limit]
  );
  return {
    events: res.rows.map((r) => ({
      projectId: r.project_id,
      seq: Number(r.seq),
      opId: r.op_id ?? null,
      actorId: r.actor_id ?? null,
      kind: r.kind,
      payload: r.payload ?? {},
      createdAt: new Date(r.created_at).toISOString()
    })),
    headSeq,
    resetRequired: false
  };
}
