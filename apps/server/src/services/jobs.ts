import { randomUUID } from 'node:crypto';
import type { GenerateParams, JobDTO, JobStatus, Protocol } from '@aiw/contracts';
import { CreateJobSchema } from '@aiw/contracts';
import { err, validateParamsForModel } from '@aiw/domain';
import type { AppContext } from '../context.js';
import { parse, type AuthContext } from '../http.js';
import { MODEL_SELECT, type ModelRow } from './catalog.js';
import { computeProjectStatuses } from './status.js';
import { reserveQuota, releaseQuota, todayInTz } from './quota.js';
import { ACTIVE_JOB_STATUSES } from './access.js';

export type JobSnapshot = {
  params: GenerateParams;
  modelAlias: string;
  modelExternalId: string;
  channelId: string;
  channelName: string;
  protocol: Protocol;
  adapterVersion: string;
  modelRevisionId: string;
  baseUrl: string;
  timeoutMs: number;
  inputVersionIds: string[];
  inputModes: Array<'follow' | 'pinned'>;
  contentRev: number;
  outputRev: number;
  day: string;
};

export function mapJob(r: any): JobDTO {
  return {
    id: r.id,
    projectId: r.project_id,
    nodeId: r.node_id,
    userId: r.user_id,
    userName: r.user_name ?? '',
    requestId: r.request_id,
    status: r.status as JobStatus,
    attempt: Number(r.attempt),
    modelAlias: r.snapshot?.modelAlias ?? '',
    channelName: r.snapshot?.channelName ?? '',
    requestedCount: Number(r.requested_count),
    outputRev: Number(r.output_rev),
    errorCategory: r.error_code ?? null,
    errorMessage: r.error_message ?? null,
    warnings: r.warnings ?? [],
    resultVersionIds: r.result_version_ids ?? [],
    upstreamId: r.upstream_id ?? null,
    usage: {
      images: Number(r.settled_images ?? 0),
      estimatedAmount: r.estimated_amount ?? null,
      reportedAmount: r.reported_amount ?? null,
      currency: r.currency ?? null,
      source: (r.usage_source ?? 'unknown') as 'estimate' | 'reported' | 'unknown'
    },
    cancelRequested: Boolean(r.cancel_requested),
    createdAt: new Date(r.created_at).toISOString(),
    startedAt: r.started_at ? new Date(r.started_at).toISOString() : null,
    finishedAt: r.finished_at ? new Date(r.finished_at).toISOString() : null
  };
}

const JOB_SELECT = `
  select j.*, u.display_name as user_name,
         coalesce((select array_agg(v.id order by v.output_index) from versions v where v.job_id = j.id and v.deleted_at is null), '{}') as result_version_ids,
         coalesce((select count(*) from versions v where v.job_id = j.id), 0) as settled_images
    from jobs j join users u on u.id = j.user_id
`;

async function appendJobEvent(
  q: { query: (text: string, values?: unknown[]) => Promise<{ rows: any[] }> },
  projectId: string,
  actorId: string | null,
  jobId: string,
  payload: Record<string, unknown>
): Promise<number> {
  const seqRes = await q.query('update projects set head_seq = head_seq + 1, updated_at = now() where id = $1 returning head_seq', [projectId]);
  const seq = Number(seqRes.rows[0].head_seq);
  await q.query(
    `insert into project_events (project_id, seq, actor_id, kind, payload) values ($1,$2,$3,'job.updated',$4)`,
    [projectId, seq, actorId, JSON.stringify({ jobId, ...payload })]
  );
  return seq;
}

/**
 * 提交生成：校验角色、节点修订、输入版本、渠道状态、参数与配额；
 * 事务内冻结参数与版本、预留张数、创建 queued 任务并写事件。
 */
export async function createJob(
  ctx: AppContext,
  auth: AuthContext,
  nodeId: string,
  raw: unknown
): Promise<{ jobId: string; status: JobStatus; deduped: boolean; headSeq: number }> {
  const body = parse(CreateJobSchema, raw);

  const client = await ctx.pool.connect();
  try {
    await client.query('begin');
    // 与画布命令、结果入库统一按项目 → 节点的顺序加锁。
    const projRes = await client.query<any>(
      'select * from projects where id = (select project_id from nodes where id = $1) for update', [nodeId]
    );
    const nodeRes = await client.query<any>('select * from nodes where id = $1 for update', [nodeId]);
    const node = nodeRes.rows[0];
    if (!node || node.deleted_at) throw err.notFound('节点不存在或已删除');
    if (node.type !== 'generate') throw err.unprocessable('只有生图节点可以运行');
    const projectId = node.project_id as string;

    const project = projRes.rows[0];
    if (!project || project.deleted_at) throw err.notFound('项目不存在或不可见');
    const memberRes = await client.query<{ role: string }>('select role from project_members where project_id = $1 and user_id = $2', [projectId, auth.userId]);
    const role = project.owner_id === auth.userId ? 'owner' : (memberRes.rows[0]?.role ?? null);
    if (!role) throw err.notFound('项目不存在或不可见');
    if (role === 'viewer') throw err.forbidden('查看者不能生成');
    if (project.archived_at) throw err.conflict('项目已归档，不能生成');

    // 请求重发使用相同 requestId 返回同一任务
    const existing = await client.query<any>('select id, status, project_id from jobs where user_id = $1 and request_id = $2', [auth.userId, body.requestId]);
    if (existing.rows[0]) {
      await client.query('commit');
      return { jobId: existing.rows[0].id, status: existing.rows[0].status, deduped: true, headSeq: Number(project.head_seq) };
    }

    if (Number(node.content_rev) !== body.expectedContentRev) {
      throw err.conflict('节点已被修改，请确认后重新提交', {
        currentRev: { [nodeId]: Number(node.content_rev) },
        details: { kind: 'contentRevChanged' }
      });
    }

    const { statuses } = await computeProjectStatuses(client, projectId);
    const status = statuses.get(nodeId);
    if (!status) throw err.unprocessable('无法计算节点状态');
    // 画布显式提交了所见版本时，允许使用已有的上游成图，下面仍逐个核对版本。
    if (status.kind === 'invalidConfig' || status.kind === 'missingInput' ||
        (status.kind === 'upstreamChainIncomplete' && !body.expectedInputVersionIds)) {
      throw err.conflict('上游或配置尚未就绪，不能生成', {
        details: {
          kind: status.kind,
          reasons: status.reasons,
          earliestPendingNodeId: status.reasons.find((r) => r.kind === 'upstreamChainIncomplete')?.nodeId ?? null
        }
      });
    }

    const modelRes = await client.query<ModelRow>(`${MODEL_SELECT} where m.id = $1`, [node.model_id]);
    const model = modelRes.rows[0];
    if (!model) throw err.unprocessable('请先为节点选择模型');
    if (!model.published || !model.enabled) throw err.unprocessable('所选模型已下架');
    if (!model.channel_enabled) throw err.conflict('模型所属渠道已停用');

    const edgeRes = await client.query<any>(
      `select e.*, src.current_version_id as src_current
         from edges e join nodes src on src.id = e.source_id
        where e.target_id = $1 and e.deleted_at is null order by e.position`,
      [nodeId]
    );
    const resolved = edgeRes.rows.map((e) => ({
      position: Number(e.position),
      versionId: e.mode === 'pinned' ? (e.pinned_version_id as string | null) : (e.src_current as string | null),
      mode: e.mode as 'follow' | 'pinned'
    }));
    if (resolved.some((r) => r.versionId === null)) throw err.conflict('参考图尚未就绪');

    if (body.expectedInputVersionIds) {
      const actual = resolved.map((r) => r.versionId);
      if (JSON.stringify(actual) !== JSON.stringify(body.expectedInputVersionIds)) {
        throw err.conflict('输入版本已变化，请重新确认', {
          details: { expected: body.expectedInputVersionIds, actual }
        });
      }
    }

    const params = validateParamsForModel(
      { ...(node.params ?? {}), count: body.count ?? (node.params?.count ?? 1) } as GenerateParams,
      model.capabilities,
      resolved.length
    );

    const active = await client.query<{ id: string; status: string }>(
      `select id, status from jobs where node_id = $1 and status = any($2::text[]) limit 1`,
      [nodeId, ACTIVE_JOB_STATUSES]
    );
    if (active.rows[0]) {
      throw err.conflict(
        active.rows[0].status === 'unknown'
          ? '该节点有结果待核对的任务，确认风险后才能新开任务'
          : '该节点已有进行中的任务',
        { details: { jobId: active.rows[0].id, status: active.rows[0].status } }
      );
    }

    const day = todayInTz(ctx);
    await reserveQuota(client, auth.userId, day, params.count ?? 1, auth.dailyImageLimit);

    const versionIds = resolved.map((r) => r.versionId as string);
    const snapshot: JobSnapshot = {
      params,
      modelAlias: model.alias,
      modelExternalId: model.external_id,
      channelId: model.channel_id,
      channelName: model.channel_name,
      protocol: model.protocol,
      adapterVersion: model.adapter_version,
      modelRevisionId: model.revision_id,
      baseUrl: '',
      timeoutMs: 180000,
      inputVersionIds: versionIds,
      inputModes: resolved.map((r) => r.mode),
      contentRev: Number(node.content_rev),
      outputRev: Number(node.output_rev),
      day
    };

    const channelRes = await client.query<any>(
      `select cr.base_url, cr.limits from channels c join channel_revisions cr on cr.channel_id = c.id and cr.revision = c.current_revision where c.id = $1`,
      [model.channel_id]
    );
    snapshot.baseUrl = channelRes.rows[0]?.base_url ?? '';
    snapshot.timeoutMs = Number(channelRes.rows[0]?.limits?.timeoutMs ?? 180000);

    const estimated = model.price ? (Number(model.price.amount) * (params.count ?? 1)).toFixed(6) : null;
    const jobId = randomUUID();
    await client.query(
      `insert into jobs (id, project_id, node_id, user_id, request_id, status, snapshot, output_rev, requested_count,
                          model_revision_id, channel_id, estimated_amount, currency, usage_source, next_run_at)
       values ($1,$2,$3,$4,$5,'queued',$6,$7,$8,$9,$10,$11,$12,$13, now())`,
      [
        jobId,
        projectId,
        nodeId,
        auth.userId,
        body.requestId,
        JSON.stringify(snapshot),
        snapshot.outputRev,
        params.count ?? 1,
        model.revision_id,
        model.channel_id,
        estimated,
        model.price?.currency ?? null,
        estimated ? 'estimate' : 'unknown'
      ]
    );
    for (const r of resolved) {
      await client.query('insert into job_inputs (job_id, position, version_id) values ($1,$2,$3)', [jobId, r.position, r.versionId]);
    }
    await client.query(
      `insert into usage_ledger (job_id, kind, amount, currency, units, source) values ($1,'reserve',$2,$3,$4,$5)
       on conflict (job_id, kind) do nothing`,
      [jobId, estimated, model.price?.currency ?? null, params.count ?? 1, estimated ? 'estimate' : 'unknown']
    );

    const seq = await appendJobEvent(client, projectId, auth.userId, jobId, { status: 'queued', nodeId });
    await client.query('commit');

    ctx.hub.broadcastRaw(projectId, {
      projectId,
      seq,
      opId: null,
      actorId: auth.userId,
      kind: 'job.updated',
      payload: { jobId, status: 'queued', nodeId },
      createdAt: new Date().toISOString()
    });

    return { jobId, status: 'queued', deduped: false, headSeq: seq };
  } catch (e) {
    await client.query('rollback').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

/** 取消：queued 可撤销并释放预留；已发送仅记录请求，不保证停止或退款。 */
export async function cancelJob(ctx: AppContext, auth: AuthContext, jobId: string): Promise<{ status: JobStatus; message: string }> {
  const client = await ctx.pool.connect();
  try {
    await client.query('begin');
    const res = await client.query<any>(`${JOB_SELECT} where j.id = $1 for update of j`, [jobId]);
    const job = res.rows[0];
    if (!job) throw err.notFound('任务不存在');

    const projRes = await client.query<any>('select * from projects where id = $1', [job.project_id]);
    const project = projRes.rows[0];
    const memberRes = await client.query<{ role: string }>('select role from project_members where project_id = $1 and user_id = $2', [job.project_id, auth.userId]);
    const role = project.owner_id === auth.userId ? 'owner' : (memberRes.rows[0]?.role ?? null);
    if (!role) throw err.notFound('任务不存在');
    if (role === 'viewer') throw err.forbidden('查看者不能取消任务');
    if (role === 'editor' && job.user_id !== auth.userId) throw err.forbidden('只能取消自己的任务');

    const status = job.status as JobStatus;
    if (status === 'queued' || (status === 'claimed' && !job.dispatched_at)) {
      await client.query(
        `update jobs set status = 'canceled', cancel_requested = true, finished_at = now() where id = $1`,
        [jobId]
      );
      await releaseQuota(client, job.user_id, job.snapshot?.day ?? todayInTz(ctx), Number(job.requested_count));
      await client.query(
        `insert into usage_ledger (job_id, kind, units, source) values ($1,'release',$2,'estimate') on conflict (job_id, kind) do nothing`,
        [jobId, Number(job.requested_count)]
      );
      const seq = await appendJobEvent(client, job.project_id, auth.userId, jobId, { status: 'canceled', nodeId: job.node_id });
      await client.query('commit');
      ctx.hub.broadcastRaw(job.project_id, {
        projectId: job.project_id,
        seq,
        opId: null,
        actorId: auth.userId,
        kind: 'job.updated',
        payload: { jobId, status: 'canceled', nodeId: job.node_id },
        createdAt: new Date().toISOString()
      });
      return { status: 'canceled', message: '任务已取消并释放预留' };
    }

    if (['dispatching', 'running', 'persisting'].includes(status)) {
      await client.query('update jobs set cancel_requested = true where id = $1', [jobId]);
      await client.query('commit');
      return { status, message: '已提交，无法保证停止或退款' };
    }

    if (status === 'unknown') {
      throw err.conflict('结果待核对的任务不能直接取消，请联系管理员处理');
    }
    throw err.conflict('任务已结束，无法取消');
  } catch (e) {
    await client.query('rollback').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

export async function listProjectJobs(ctx: AppContext, auth: AuthContext, projectId: string, status?: string): Promise<JobDTO[]> {
  const access = await ctx.pool.query<any>(
    `select p.owner_id, pm.role from projects p left join project_members pm on pm.project_id = p.id and pm.user_id = $2 where p.id = $1`,
    [projectId, auth.userId]
  );
  const row = access.rows[0];
  if (!row || (row.owner_id !== auth.userId && !row.role)) throw err.notFound('项目不存在或不可见');

  const params: unknown[] = [projectId];
  let where = 'j.project_id = $1';
  if (status) {
    params.push(status);
    where += ` and j.status = $${params.length}`;
  }
  const res = await ctx.pool.query<any>(`${JOB_SELECT} where ${where} order by j.created_at desc limit 100`, params);
  return res.rows.map(mapJob);
}

export async function getJob(ctx: AppContext, auth: AuthContext, jobId: string): Promise<JobDTO> {
  const res = await ctx.pool.query<any>(`${JOB_SELECT} where j.id = $1`, [jobId]);
  const job = res.rows[0];
  if (!job) throw err.notFound('任务不存在');
  const access = await ctx.pool.query<any>(
    `select p.owner_id, pm.role from projects p left join project_members pm on pm.project_id = p.id and pm.user_id = $2 where p.id = $1`,
    [job.project_id, auth.userId]
  );
  const row = access.rows[0];
  if (!row || (row.owner_id !== auth.userId && !row.role)) throw err.notFound('任务不存在');
  return mapJob(job);
}
