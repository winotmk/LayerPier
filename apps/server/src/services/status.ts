import type { ModelCapabilities, NodeStatus } from '@aiw/contracts';
import { computeNodeStatuses, type StatusEdge, type StatusModel, type StatusNode, type StatusVersion } from '@aiw/domain';
import type { AppContext } from '../context.js';
import { MODEL_SELECT, type ModelRow } from './catalog.js';
import type { Queryable } from './mappers.js';
import { loadVersionInputs } from './versions.js';

export interface StatusBundle {
  statuses: Map<string, NodeStatus>;
  models: Map<string, StatusModel>;
}

export function modelKey(row: Pick<ModelRow, 'revision_id' | 'external_id'>): string {
  // 签名使用模型配置修订，不含价格、显示名与密钥
  return `${row.revision_id}:${row.external_id}`;
}

/** 读取项目图并计算每个节点的失效状态。 */
export async function computeProjectStatuses(q: Queryable, projectId: string): Promise<StatusBundle> {
  const [nodeRes, edgeRes, modelRes] = await Promise.all([
    q.query('select * from nodes where project_id = $1', [projectId]),
    q.query('select * from edges where project_id = $1', [projectId]),
    q.query(MODEL_SELECT)
  ]);

  const nodes: StatusNode[] = nodeRes.rows.map((r) => ({
    id: r.id,
    type: r.type,
    name: r.name,
    params: r.params ?? {},
    modelId: r.model_id ?? null,
    currentVersionId: r.current_version_id ?? null,
    deletedAt: r.deleted_at ? new Date(r.deleted_at).toISOString() : null
  }));
  const edges: StatusEdge[] = edgeRes.rows.map((r) => ({
    id: r.id,
    sourceId: r.source_id,
    targetId: r.target_id,
    position: Number(r.position),
    mode: r.mode,
    pinnedVersionId: r.pinned_version_id ?? null,
    deletedAt: r.deleted_at ? new Date(r.deleted_at).toISOString() : null
  }));

  const currentIds = nodes.map((n) => n.currentVersionId).filter((v): v is string => Boolean(v));
  const versionRows = currentIds.length
    ? await q.query('select * from versions where id = any($1::uuid[])', [currentIds])
    : { rows: [] as any[] };
  const inputMap = await loadVersionInputs(q, currentIds);
  const shaRes = currentIds.length
    ? await q.query('select v.id, f.sha256 from versions v join files f on f.id = v.file_id where v.id = any($1::uuid[])', [currentIds])
    : { rows: [] as any[] };

  const versions: StatusVersion[] = versionRows.rows.map((r) => ({
    id: r.id,
    nodeId: r.node_id,
    number: Number(r.number),
    inputHash: r.input_hash ?? null,
    config: r.config_snapshot
      ? {
          prompt: r.config_snapshot.prompt ?? '',
          negativePrompt: r.config_snapshot.negativePrompt,
          size: r.config_snapshot.size,
          quality: r.config_snapshot.quality,
          count: Number(r.config_snapshot.count ?? 1),
          seed: r.config_snapshot.seed,
          transparent: r.config_snapshot.transparent,
          modelKey: r.config_snapshot.modelRevisionId ? `${r.config_snapshot.modelRevisionId}:${r.config_snapshot.modelExternalId ?? ''}` : ''
        }
      : null,
    inputs: inputMap.get(r.id) ?? []
  }));

  const models = new Map<string, StatusModel>();
  for (const m of modelRes.rows as ModelRow[]) {
    models.set(m.model_id, {
      id: m.model_id,
      modelKey: modelKey(m),
      enabled: m.enabled && m.published && m.channel_enabled,
      capabilities: m.capabilities as ModelCapabilities
    });
  }

  const versionSha = new Map<string, string>();
  for (const r of shaRes.rows) versionSha.set(r.id, r.sha256);

  const statuses = computeNodeStatuses({ nodes, edges, versions, models, versionSha });
  return { statuses, models };
}

export async function getProjectStatuses(ctx: AppContext, projectId: string): Promise<NodeStatus[]> {
  const { statuses } = await computeProjectStatuses(ctx.pool, projectId);
  return [...statuses.values()];
}
