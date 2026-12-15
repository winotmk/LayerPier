import type { Snapshot } from '@aiw/contracts';
import { PROTOCOL_VERSION } from '@aiw/contracts';
import type { AppContext } from '../context.js';
import type { AuthContext } from '../http.js';
import { err } from '@aiw/domain';
import { VERSION_INPUT_SELECT, VERSION_SELECT, mapEdge, mapNode, mapVersion } from './mappers.js';
import { computeProjectStatuses } from './status.js';

/** 画布初始加载：同一事务内读取节点、边、当前版本、任务与 headSeq，保证一致性。 */
export async function getSnapshot(
  ctx: AppContext,
  auth: AuthContext,
  projectId: string
): Promise<Snapshot & { title: string; statuses: unknown[]; leases: unknown[] }> {
  const client = await ctx.pool.connect();
  try {
    await client.query('begin isolation level repeatable read read only');
    const projRes = await client.query<any>(
      `select p.*, pm.role as member_role
         from projects p left join project_members pm on pm.project_id = p.id and pm.user_id = $2
        where p.id = $1`,
      [projectId, auth.userId]
    );
    const project = projRes.rows[0];
    if (!project) throw err.notFound('项目不存在或不可见');
    const role = project.owner_id === auth.userId ? 'owner' : (project.member_role as string | null);
    if (!role) throw err.notFound('项目不存在或不可见');
    if (project.deleted_at) throw err.notFound('项目已在回收站');

    const [nodeRes, edgeRes, jobRes] = await Promise.all([
      client.query('select * from nodes where project_id = $1 and deleted_at is null order by created_at', [projectId]),
      client.query('select * from edges where project_id = $1 and deleted_at is null order by target_id, position', [projectId]),
      client.query(
        `select id, node_id, user_id, request_id, status, attempt, error_code, error_message, warnings,
                result_version_ids, upstream_id, requested_count, output_rev, cancel_requested, created_at, started_at, finished_at
           from (
             select j.*, coalesce(
               (select array_agg(v.id order by v.output_index) from versions v where v.job_id = j.id and v.deleted_at is null), '{}'
             ) as result_version_ids
             from jobs j where j.project_id = $1
           ) t
          order by created_at desc limit 100`,
        [projectId]
      )
    ]);

    const nodes = nodeRes.rows.map(mapNode);
    const edges = edgeRes.rows.map(mapEdge);
    const visibleVersionIds = [...new Set([
      ...nodes.map((node) => node.currentVersionId),
      ...edges.map((edge) => edge.pinnedVersionId)
    ].filter((id): id is string => id !== null))];
    const versionRows = visibleVersionIds.length
      ? await client.query(`${VERSION_SELECT} where v.id = any($1::uuid[])`, [visibleVersionIds])
      : { rows: [] as any[] };
    const inputRows = visibleVersionIds.length
      ? await client.query(`${VERSION_INPUT_SELECT} where vi.version_id = any($1::uuid[])`, [visibleVersionIds])
      : { rows: [] as any[] };
    const versions = versionRows.rows.map((r) => mapVersion(r, inputRows.rows));

    const leaseRes = await client.query<any>(
      `select l.*, u.display_name from node_leases l join users u on u.id = l.user_id
        where l.project_id = $1 and l.expires_at > now()`,
      [projectId]
    );

    const { statuses } = await computeProjectStatuses(client, projectId);
    await client.query('commit');

    return {
      projectId,
      title: String(project.title),
      headSeq: Number(project.head_seq),
      nodes,
      edges,
      versions,
      jobs: jobRes.rows.map((r) => ({
        id: r.id,
        nodeId: r.node_id,
        userId: r.user_id,
        requestId: r.request_id,
        status: r.status,
        attempt: Number(r.attempt),
        errorCategory: r.error_code ?? null,
        errorMessage: r.error_message ?? null,
        warnings: r.warnings ?? [],
        resultVersionIds: r.result_version_ids ?? [],
        upstreamId: r.upstream_id ?? null,
        requestedCount: Number(r.requested_count),
        outputRev: Number(r.output_rev),
        cancelRequested: Boolean(r.cancel_requested),
        createdAt: new Date(r.created_at).toISOString(),
        startedAt: r.started_at ? new Date(r.started_at).toISOString() : null,
        finishedAt: r.finished_at ? new Date(r.finished_at).toISOString() : null
      })),
      role: role as Snapshot['role'],
      archived: Boolean(project.archived_at),
      protocolVersion: PROTOCOL_VERSION,
      statuses: [...statuses.values()],
      leases: leaseRes.rows.map((r) => ({
        nodeId: r.node_id,
        userId: r.user_id,
        displayName: r.display_name,
        tabId: r.tab_id,
        leaseId: r.lease_id,
        expiresAt: new Date(r.expires_at).toISOString()
      }))
    };
  } catch (e) {
    await client.query('rollback').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}
