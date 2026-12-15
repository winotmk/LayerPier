import type { EdgeDTO, NodeDTO, VersionDTO } from '@aiw/contracts';

export interface Queryable {
  query: <R = any>(text: string, values?: unknown[]) => Promise<{ rows: R[]; rowCount: number | null }>;
}

export function mapNode(r: any): NodeDTO {
  return {
    id: r.id,
    projectId: r.project_id,
    type: r.type,
    name: r.name,
    x: Number(r.x),
    y: Number(r.y),
    params: r.params ?? {},
    modelId: r.model_id ?? null,
    currentVersionId: r.current_version_id ?? null,
    contentRev: Number(r.content_rev),
    layoutRev: Number(r.layout_rev),
    outputRev: Number(r.output_rev),
    nextVersion: Number(r.next_version),
    deletedAt: r.deleted_at ? new Date(r.deleted_at).toISOString() : null,
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString()
  };
}

export function mapEdge(r: any): EdgeDTO {
  return {
    id: r.id,
    projectId: r.project_id,
    sourceId: r.source_id,
    targetId: r.target_id,
    position: Number(r.position),
    mode: r.mode,
    pinnedVersionId: r.pinned_version_id ?? null,
    rev: Number(r.rev),
    deletedAt: r.deleted_at ? new Date(r.deleted_at).toISOString() : null
  };
}

export const VERSION_SELECT = `
  select v.*, f.width as file_width, f.height as file_height, f.bytes as file_bytes,
         u.display_name as creator_name
    from versions v
    join files f on f.id = v.file_id
    left join users u on u.id = v.creator_id
`;

export const VERSION_INPUT_SELECT = `
  select vi.version_id, vi.position, vi.source_version_id, vi.original_mode, sv.node_id as source_node_id
    from version_inputs vi
    join versions sv on sv.id = vi.source_version_id
`;

export function mapVersion(r: any, inputs: any[]): VersionDTO {
  return {
    id: r.id,
    nodeId: r.node_id,
    projectId: r.project_id,
    number: Number(r.number),
    fileId: r.file_id,
    thumbUrl: `/api/v1/files/${r.file_id}?variant=thumb`,
    previewUrl: `/api/v1/files/${r.file_id}?variant=preview`,
    originalUrl: `/api/v1/files/${r.file_id}?variant=original`,
    width: Number(r.file_width),
    height: Number(r.file_height),
    bytes: Number(r.file_bytes),
    jobId: r.job_id ?? null,
    outputIndex: r.output_index === null || r.output_index === undefined ? null : Number(r.output_index),
    creatorId: r.creator_id ?? null,
    creatorName: r.creator_name ?? null,
    configSnapshot: r.config_snapshot ?? null,
    inputHash: r.input_hash ?? null,
    inputs: inputs
      .filter((i) => i.version_id === r.id)
      .sort((a, b) => a.position - b.position)
      .map((i) => ({
        position: Number(i.position),
        sourceVersionId: i.source_version_id,
        sourceNodeId: i.source_node_id,
        originalMode: i.original_mode
      })),
    basedOnOldConfig: Boolean(r.based_on_old_config),
    createdAt: new Date(r.created_at).toISOString()
  };
}

export async function loadVersion(q: Queryable, versionId: string): Promise<VersionDTO | null> {
  const res = await q.query(`${VERSION_SELECT} where v.id = $1 and v.deleted_at is null`, [versionId]);
  const row = res.rows[0];
  if (!row) return null;
  const inputs = await q.query(`${VERSION_INPUT_SELECT} where vi.version_id = $1`, [versionId]);
  return mapVersion(row, inputs.rows);
}
