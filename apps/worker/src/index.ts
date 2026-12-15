import { randomUUID } from 'node:crypto';
import { createPool, type Pool } from '@aiw/db';
import { LocalStorage, applyFit, extForFormat, planFit, processImage, readImageSize, sha256, storageKeyFor } from '@aiw/storage';
import { ProviderError, createAdapterRegistry, getAdapter, type ChannelConfig, type GenerateResult, type ImageAdapter } from '@aiw/providers';
import { computeInputSignature } from '@aiw/domain';
import { loadConfig } from '../../server/src/config.js';
import { loadVersion, mapNode } from '../../server/src/services/mappers.js';
import { decryptSecret } from '../../server/src/crypto.js';

const cfg = loadConfig();
const pool = createPool({ url: cfg.databaseUrl, max: 10, applicationName: 'aiw-worker' });
const storage = new LocalStorage(cfg.dataRoot);
const adapters = createAdapterRegistry({
  policy: { allowedHosts: cfg.providerAllowedHosts, allowInsecureLocalhost: cfg.allowLocalUpstream }
});

const workerId = `worker-${process.pid}-${randomUUID().slice(0, 8)}`;
const inFlight = new Set<string>();
const MAX_ATTEMPTS = 3;
const LEASE_SEC = 60;

function log(event: string, data: Record<string, unknown> = {}): void {
  if (cfg.logLevel === 'silent') return;
  console.log(JSON.stringify({ at: new Date().toISOString(), worker: workerId, event, ...data }));
}

/** 领取到期任务：短事务 + FOR UPDATE SKIP LOCKED，按渠道与用户限流。 */
async function claim(): Promise<Array<{ id: string; attempt: number }>> {
  const client = await pool.connect();
  const claimed: Array<{ id: string; attempt: number }> = [];
  try {
    await client.query('begin');
    const res = await client.query<any>(
      `select j.*, c.current_revision, cr.limits
         from jobs j
         join channels c on c.id = j.channel_id
         join channel_revisions cr on cr.channel_id = c.id and cr.revision = c.current_revision
        where j.status = 'queued' and j.next_run_at <= now()
        order by j.next_run_at
        limit 20
        for update of j skip locked`
    );

    for (const job of res.rows) {
      if (inFlight.size + claimed.length >= cfg.workerConcurrency) break;
      const limits = job.limits ?? {};
      const channelLimit = Number(limits.concurrency ?? 2);
      const userLimit = 2;

      const channelActive = await client.query<{ c: string }>(
        `select count(*)::text as c from jobs where channel_id = $1 and status in ('claimed','dispatching','running','persisting')`,
        [job.channel_id]
      );
      if (Number(channelActive.rows[0]?.c ?? 0) >= channelLimit) continue;

      const userActive = await client.query<{ c: string }>(
        `select count(*)::text as c from jobs where user_id = $1 and status in ('claimed','dispatching','running','persisting')`,
        [job.user_id]
      );
      if (Number(userActive.rows[0]?.c ?? 0) >= userLimit) continue;

      const recent = await client.query<{ c: string }>(
        `select count(*)::text as c from jobs where channel_id = $1 and dispatched_at > now() - interval '1 minute'`,
        [job.channel_id]
      );
      if (Number(recent.rows[0]?.c ?? 0) >= Number(limits.requestsPerMinute ?? 30)) continue;

      const nodeRes = await client.query<{ deleted_at: Date | null }>('select deleted_at from nodes where id = $1', [job.node_id]);
      if (nodeRes.rows[0]?.deleted_at) {
        await client.query(`update jobs set status = 'canceled', finished_at = now(), error_message = '节点已删除' where id = $1`, [job.id]);
        continue;
      }

      const upd = await client.query<{ attempt: number }>(
        `update jobs set status = 'claimed', attempt = attempt + 1,
                          lease_until = now() + interval '${LEASE_SEC} seconds',
                          started_at = coalesce(started_at, now())
          where id = $1 returning attempt`,
        [job.id]
      );
      claimed.push({ id: job.id, attempt: Number(upd.rows[0]!.attempt) });
    }
    await client.query('commit');
  } catch (e) {
    await client.query('rollback').catch(() => undefined);
    log('claim_error', { message: (e as Error).message });
  } finally {
    client.release();
  }
  return claimed;
}

async function loadChannelConfig(channelId: string): Promise<ChannelConfig> {
  const res = await pool.query<any>(
    `select c.id, c.name, cr.protocol, cr.base_url, cr.limits, s.ciphertext, s.nonce, s.tag, s.key_id
       from channels c
       join channel_revisions cr on cr.channel_id = c.id and cr.revision = c.current_revision
       left join secrets s on s.channel_id = c.id
      where c.id = $1`,
    [channelId]
  );
  const row = res.rows[0];
  if (!row) throw new ProviderError('invalidParams', '渠道不存在');
  const secret = row.ciphertext ? decryptSecret({ ciphertext: row.ciphertext, nonce: row.nonce, tag: row.tag }, cfg.providerMasterKey, row.key_id) : null;
  return {
    id: row.id,
    name: row.name,
    protocol: row.protocol,
    baseUrl: row.base_url,
    secret,
    timeoutMs: Number(row.limits?.timeoutMs ?? 180000)
  };
}

async function loadInputImages(versionIds: string[]) {
  const images = [];
  for (const versionId of versionIds) {
    const res = await pool.query<any>(
      'select f.variants, f.mime from versions v join files f on f.id = v.file_id where v.id = $1',
      [versionId]
    );
    const row = res.rows[0];
    if (!row) throw new ProviderError('invalidParams', '参考图版本不存在');
    const key = (row.variants as { work?: { key: string } }).work?.key;
    if (!key) throw new ProviderError('invalidParams', '参考图缺少工作图');
    images.push({ data: await storage.read(key), mime: row.mime as string });
  }
  return images;
}

async function markDispatching(jobId: string, attempt: number): Promise<'ok' | 'canceled'> {
  const res = await pool.query<{ cancel_requested: boolean }>(
    `update jobs set status = 'dispatching', dispatched_at = now(),
                      upstream_idempotency_key = $3,
                      lease_until = now() + interval '${LEASE_SEC} seconds'
      where id = $1 and attempt = $2 and status = 'claimed'
      returning cancel_requested`,
    [jobId, attempt, `${jobId}:${attempt}`]
  );
  if (!res.rows[0]) return 'canceled';
  return res.rows[0].cancel_requested ? 'canceled' : 'ok';
}

async function setStatus(jobId: string, attempt: number, status: string, extra: Record<string, unknown> = {}): Promise<void> {
  const fields = Object.keys(extra);
  const sets = fields.map((f, i) => `${f} = $${i + 4}`).join(', ');
  await pool.query(
    `update jobs set status = $3${sets ? ', ' + sets : ''} where id = $1 and attempt = $2`,
    [jobId, attempt, status, ...fields.map((f) => extra[f])]
  );
}

async function finalize(jobId: string, attempt: number, results: Array<{ data: Buffer; mime: string }>, meta: { upstreamId: string | null; reportedAmount: string | null; currency: string | null; warnings: string[] }): Promise<void> {
  const jobRes = await pool.query<any>('select * from jobs where id = $1', [jobId]);
  const job = jobRes.rows[0];
  if (!job) return;
  const snapshot = job.snapshot;
  const adapter = getAdapter(adapters, snapshot.protocol);

  // 1) 结果先落持久暂存，再校验、生成缩略图
  const staged: Array<{ key: string; sha: string; mime: string; width: number; height: number; variants: any; bytes: number }> = [];
  for (let i = 0; i < results.length; i++) {
    const raw = results[i]!;
    const processed = await processImage(raw.data, { maxBytes: cfg.maxUploadMib * 1024 * 1024, maxPixels: 40_000_000 });
    const sha = sha256(raw.data);
    const ext = extForFormat(processed.format);
    const keys = {
      original: storageKeyFor(job.project_id, sha, 'original', ext),
      work: storageKeyFor(job.project_id, sha, 'work', ext),
      preview: storageKeyFor(job.project_id, sha, 'preview', ext),
      thumb: storageKeyFor(job.project_id, sha, 'thumb', ext)
    };
    await storage.write(keys.original, processed.original);
    await storage.write(keys.work, processed.work);
    await storage.write(keys.preview, processed.preview);
    await storage.write(keys.thumb, processed.thumb);
    staged.push({
      key: keys.original,
      sha,
      mime: processed.mime,
      width: processed.width,
      height: processed.height,
      bytes: raw.data.byteLength,
      variants: {
        work: { key: keys.work, width: processed.width, height: processed.height },
        preview: { key: keys.preview, width: Math.min(processed.width, 1280), height: Math.min(processed.height, 1280) },
        thumb: { key: keys.thumb, width: Math.min(processed.width, 384), height: Math.min(processed.height, 384) }
      }
    });
  }

  await pool.query(
    `update jobs set status = 'persisting', staged_results = $3, upstream_id = $4, warnings = $5
      where id = $1 and attempt = $2`,
    [jobId, attempt, JSON.stringify(staged), meta.upstreamId, JSON.stringify(meta.warnings)]
  );

  await commitResults(jobId, attempt, meta.reportedAmount, meta.currency, adapter.adapterVersion);
}

/** 最终事务：核验 attempt 与状态，分配版本号、落版本与输入、条件切换当前版本、释放配额、结算用量、写事件。 */
async function commitResults(jobId: string, attempt: number, reportedAmount: string | null, currency: string | null, adapterVersion: string): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('begin');
    const jobRes = await client.query<any>('select * from jobs where id = $1 for update', [jobId]);
    const job = jobRes.rows[0];
    if (!job || job.status !== 'persisting' || Number(job.attempt) !== attempt) {
      await client.query('rollback');
      return;
    }
    const snapshot = job.snapshot;
    const staged: any[] = job.staged_results ?? [];
    await client.query('select id from projects where id = $1 for update', [job.project_id]);
    const nodeRes = await client.query<any>('select * from nodes where id = $1 for update', [job.node_id]);
    const node = nodeRes.rows[0];

    const canSwitch =
      Boolean(node) &&
      !node.deleted_at &&
      Number(node.output_rev) === Number(snapshot.outputRev) &&
      Number(node.content_rev) === Number(snapshot.contentRev);

    const inputRows = await client.query<any>(
      `select ji.position, ji.version_id, f.sha256, v.node_id as source_node_id
         from job_inputs ji join versions v on v.id = ji.version_id join files f on f.id = v.file_id
        where ji.job_id = $1 order by ji.position`,
      [jobId]
    );

    const inputHash = computeInputSignature({
      ...snapshot.params,
      modelKey: `${snapshot.modelRevisionId}:${snapshot.modelExternalId}`,
      inputs: inputRows.rows.map((r) => ({ position: Number(r.position), versionId: r.version_id, sha256: r.sha256 }))
    });

    const configSnapshot = {
      prompt: snapshot.params.prompt,
      negativePrompt: snapshot.params.negativePrompt,
      size: snapshot.params.size,
      quality: snapshot.params.quality,
      count: snapshot.params.count,
      seed: snapshot.params.seed,
      transparent: snapshot.params.transparent,
      modelAlias: snapshot.modelAlias,
      modelExternalId: snapshot.modelExternalId,
      channelName: snapshot.channelName,
      protocol: snapshot.protocol,
      adapterVersion: snapshot.adapterVersion ?? adapterVersion,
      modelRevisionId: snapshot.modelRevisionId
    };

    const changes: any[] = [];
    let nextNumber = Number(node?.next_version ?? 1);
    let firstVersionId: string | null = null;

    for (let i = 0; i < staged.length; i++) {
      const s = staged[i];
      const fileRes = await client.query<{ id: string }>(
        `insert into files (project_id, sha256, storage_key, mime, bytes, width, height, variants, state, uploader_id)
         values ($1,$2,$3,$4,$5,$6,$7,$8,'ready',$9)
         on conflict (project_id, sha256) do update set state = 'ready'
         returning id`,
        [job.project_id, s.sha, s.key, s.mime, s.bytes, s.width, s.height, JSON.stringify(s.variants), job.user_id]
      );
      const fileId = fileRes.rows[0]!.id;
      const versionId = randomUUID();
      const number = nextNumber++;
      if (i === 0) firstVersionId = versionId;

      await client.query(
        `insert into versions (id, node_id, project_id, number, file_id, job_id, output_index, creator_id, config_snapshot, input_hash, based_on_old_config)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         on conflict (job_id, output_index) where job_id is not null do nothing`,
        [
          versionId,
          job.node_id,
          job.project_id,
          number,
          fileId,
          jobId,
          i,
          job.user_id,
          JSON.stringify(configSnapshot),
          inputHash,
          !canSwitch
        ]
      );
      for (const input of inputRows.rows) {
        await client.query(
          `insert into version_inputs (version_id, position, source_version_id, original_mode)
           values ($1,$2,$3,$4) on conflict do nothing`,
          [versionId, Number(input.position), input.version_id, snapshot.inputModes?.[Number(input.position)] ?? 'follow']
        );
      }
      changes.push({ op: 'version.created', versionId, nodeId: job.node_id, number, version: await loadVersion(client, versionId) });
    }

    if (node) {
      await client.query(
        `update nodes set next_version = $2,
                          current_version_id = case when $3::boolean then $4::uuid else current_version_id end,
                          output_rev = case when $3::boolean then output_rev + 1 else output_rev end,
                          updated_at = now()
          where id = $1`,
        [job.node_id, nextNumber, canSwitch && firstVersionId !== null, firstVersionId]
      );
    }

    if (node && !node.deleted_at) {
      const updated = await client.query('select * from nodes where id = $1', [job.node_id]);
      changes.push({ op: 'node.upsert', node: mapNode(updated.rows[0]) });
    }

    const requested = Number(job.requested_count);
    const settled = staged.length;
    const status = settled < requested ? 'partial' : 'succeeded';

    await client.query(
      `update quota_daily set reserved = greatest(0, reserved - $3), settled = settled + $4
        where user_id = $1 and day = $2`,
      [job.user_id, snapshot.day, requested, settled]
    );
    await client.query(
      `insert into usage_ledger (job_id, kind, amount, currency, units, source)
       values ($1,'settle',$2,$3,$4,$5) on conflict (job_id, kind) do nothing`,
      [jobId, reportedAmount ?? job.estimated_amount, currency ?? job.currency, settled, reportedAmount ? 'reported' : job.estimated_amount ? 'estimate' : 'unknown']
    );
    await client.query(
      `update jobs set status = $3, finished_at = now(), lease_until = null,
                        reported_amount = coalesce($4, reported_amount),
                        currency = coalesce($5, currency),
                        usage_source = $6
        where id = $1 and attempt = $2`,
      [jobId, attempt, status, reportedAmount, currency, reportedAmount ? 'reported' : job.estimated_amount ? 'estimate' : 'unknown']
    );

    const seqRes = await client.query<{ head_seq: string }>('update projects set head_seq = head_seq + 1, updated_at = now() where id = $1 returning head_seq', [job.project_id]);
    const seq = Number(seqRes.rows[0]!.head_seq);
    const payload = {
      jobId,
      status,
      nodeId: job.node_id,
      changes,
      basedOnOldConfig: !canSwitch
    };
    await client.query(
      `insert into project_events (project_id, seq, actor_id, kind, payload) values ($1,$2,$3,'job.updated',$4)`,
      [job.project_id, seq, job.user_id, JSON.stringify(payload)]
    );
    await client.query('commit');
    log('job_finished', { jobId, status, images: settled, basedOnOldConfig: !canSwitch });
  } catch (e) {
    await client.query('rollback').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

async function failJob(jobId: string, attempt: number, err: unknown): Promise<void> {
  const jobRes = await pool.query<any>('select * from jobs where id = $1', [jobId]);
  const job = jobRes.rows[0];
  if (!job) return;
  const snapshot = job.snapshot;

  if (err instanceof ProviderError) {
    const definitive = ['auth', 'invalidParams', 'contentRejected', 'noImage'].includes(err.category);
    if (definitive) {
      await pool.query(
        `update jobs set status = 'failed', finished_at = now(), lease_until = null, error_code = $3, error_message = $4
          where id = $1 and attempt = $2`,
        [jobId, attempt, err.category, err.message]
      );
      await pool.query('update quota_daily set reserved = greatest(0, reserved - $3) where user_id = $1 and day = $2', [job.user_id, snapshot.day, Number(job.requested_count)]);
      await pool.query(
        `insert into usage_ledger (job_id, kind, units, source) values ($1,'release',$2,'estimate') on conflict (job_id, kind) do nothing`,
        [jobId, Number(job.requested_count)]
      );
      log('job_failed', { jobId, reason: err.category });
      return;
    }

    if (err.definitelyNotDispatched && err.retryable && attempt < MAX_ATTEMPTS) {
      const backoff = err.retryAfterMs ?? Math.min(60_000, 2000 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 1000);
      await pool.query(
        `update jobs set status = 'queued', next_run_at = now() + ($3 || ' milliseconds')::interval,
                          lease_until = null, error_code = $4, error_message = $5
          where id = $1 and attempt = $2`,
        [jobId, attempt, String(backoff), err.category, err.message]
      );
      log('job_requeued', { jobId, attempt, reason: err.category });
      return;
    }

    if (!err.definitelyNotDispatched) {
      // 已外发但结果未知：进入 unknown，禁止自动再次付费
      await pool.query(
        `update jobs set status = 'unknown', lease_until = null, error_code = $3, error_message = $4, usage_source = 'unknown'
          where id = $1 and attempt = $2`,
        [jobId, attempt, err.category, err.message]
      );
      log('job_unknown', { jobId, reason: err.category });
      return;
    }

    await pool.query(
      `update jobs set status = 'failed', finished_at = now(), lease_until = null, error_code = $3, error_message = $4
        where id = $1 and attempt = $2`,
      [jobId, attempt, err.category, err.message]
    );
    await pool.query('update quota_daily set reserved = greatest(0, reserved - $3) where user_id = $1 and day = $2', [job.user_id, snapshot.day, Number(job.requested_count)]);
    await pool.query(
      `insert into usage_ledger (job_id, kind, units, source) values ($1,'release',$2,'estimate') on conflict (job_id, kind) do nothing`,
      [jobId, Number(job.requested_count)]
    );
    log('job_failed', { jobId, reason: err.category });
    return;
  }

  // 本地处理错误（存储、数据库）：可重试，最多两次
  if (attempt < MAX_ATTEMPTS) {
    const backoff = Math.min(60_000, 2000 * 2 ** (attempt - 1));
    await pool.query(
      `update jobs set status = 'queued', next_run_at = now() + ($3 || ' milliseconds')::interval, lease_until = null,
                        error_code = 'storage', error_message = $4
        where id = $1 and attempt = $2`,
      [jobId, attempt, String(backoff), (err as Error).message]
    );
    log('job_requeued', { jobId, attempt, reason: 'local' });
    return;
  }
  await pool.query(
    `update jobs set status = 'failed', finished_at = now(), lease_until = null, error_code = 'storage', error_message = $3
      where id = $1 and attempt = $2`,
    [jobId, attempt, (err as Error).message]
  );
  log('job_failed', { jobId, reason: 'local' });
}

async function runJob(jobId: string, attempt: number): Promise<void> {
  const jobRes = await pool.query<any>('select * from jobs where id = $1', [jobId]);
  const job = jobRes.rows[0];
  if (!job) return;
  const snapshot = job.snapshot;

  // 已落暂存的结果优先继续处理，不再外发
  if (job.staged_results && Array.isArray(job.staged_results) && job.staged_results.length > 0) {
    await commitResults(jobId, attempt, job.reported_amount ?? null, job.currency ?? null, snapshot.adapterVersion);
    return;
  }

  const adapter: ImageAdapter = getAdapter(adapters, snapshot.protocol);
  const channelCfg = await loadChannelConfig(job.channel_id);
  const capRes = await pool.query<any>('select capabilities from model_revisions where id = $1', [snapshot.modelRevisionId]);
  const capabilities = capRes.rows[0]?.capabilities;
  if (!capabilities) throw new ProviderError('invalidParams', '模型修订不存在');

  const rawImages = await loadInputImages(snapshot.inputVersionIds);

  // 模型要求具体尺寸时按声明的策略缩放或补边，禁止静默裁剪
  const fitWarnings: string[] = [];
  let images = rawImages;
  if (capabilities.requiresExactSize && snapshot.params.size) {
    const option = (capabilities.sizes ?? []).find((s: { id: string }) => s.id === snapshot.params.size);
    if (option?.width && option?.height) {
      images = [];
      for (let i = 0; i < rawImages.length; i++) {
        const img = rawImages[i]!;
        const size = await readImageSize(img.data);
        const plan = planFit(size.width, size.height, { width: option.width, height: option.height }, capabilities.fitPolicy ?? 'scale');
        images.push({ data: await applyFit(img.data, plan, size.format), mime: img.mime });
        fitWarnings.push(`参考图 ${i + 1}：${plan.description}`);
      }
    }
  }
  if (snapshot.protocol === 'minimax-h3-image') {
    const compatibleImages = [];
    for (const [index, image] of images.entries()) {
      const size = await readImageSize(image.data);
      const longSide = Math.max(size.width, size.height);
      const shortSide = Math.min(size.width, size.height);
      if (shortSide >= 128 && longSide <= 8192 && longSide <= shortSide * 4) {
        compatibleImages.push(image);
        continue;
      }
      const factor = Math.min(1, 8192 / longSide);
      const width = Math.round(size.width * factor);
      const height = Math.round(size.height * factor);
      const target = { width: Math.max(128, width, Math.ceil(height / 4)), height: Math.max(128, height, Math.ceil(width / 4)) };
      const plan = planFit(size.width, size.height, target, 'pad');
      compatibleImages.push({ ...image, data: await applyFit(image.data, plan, size.format) });
      fitWarnings.push(`参考图 ${index + 1} 已适配 MiniMax 尺寸要求：${plan.description}`);
    }
    images = compatibleImages;
  }

  const dispatch = await markDispatching(jobId, attempt);
  if (dispatch === 'canceled') {
    await pool.query(`update jobs set status = 'canceled', finished_at = now(), lease_until = null where id = $1 and attempt = $2`, [jobId, attempt]);
    await pool.query('update quota_daily set reserved = greatest(0, reserved - $3) where user_id = $1 and day = $2', [job.user_id, snapshot.day, Number(job.requested_count)]);
    return;
  }

  const controller = new AbortController();
  const heartbeat = setInterval(() => {
    void pool
      .query(`update jobs set lease_until = now() + interval '${LEASE_SEC} seconds' where id = $1 and attempt = $2`, [jobId, attempt])
      .catch(() => undefined);
    void pool
      .query('select cancel_requested, status from jobs where id = $1', [jobId])
      .then((r) => {
        if (r.rows[0]?.cancel_requested && r.rows[0]?.status === 'dispatching') {
          // 已提交后不保证停止，记录警告并继续收尾
          void pool.query(`update jobs set warnings = warnings || '["取消请求晚于提交，结果可能仍会入库"]'::jsonb where id = $1`, [jobId]);
        }
      })
      .catch(() => undefined);
  }, 15_000);

  try {
    const result: GenerateResult = await adapter.generate(channelCfg, {
      jobId,
      idempotencyKey: `${jobId}:${attempt}`,
      externalModelId: snapshot.modelExternalId,
      capabilities,
      params: snapshot.params,
      images,
      timeoutMs: snapshot.timeoutMs ?? channelCfg.timeoutMs,
      signal: controller.signal
    });
    clearInterval(heartbeat);
    await finalize(jobId, attempt, result.images, {
      upstreamId: result.upstreamId,
      reportedAmount: result.usage.reportedAmount,
      currency: result.usage.currency,
      warnings: [...result.warnings, ...fitWarnings]
    });
  } catch (e) {
    clearInterval(heartbeat);
    // MiniMax H3 不支持请求幂等，落库失败后也不能重新发图。
    const failure = snapshot.protocol === 'minimax-h3-image' && !(e instanceof ProviderError)
      ? new ProviderError('unknown', 'MiniMax 已返回生成结果，但本地保存未完成，请核对任务')
      : e;
    await failJob(jobId, attempt, failure);
  }
}

/** 租约过期恢复：未外发可回队，已外发转 unknown；persisting 从暂存继续。 */
async function recover(): Promise<void> {
  const expired = await pool.query<any>(
    `select id, attempt, dispatched_at, status from jobs
      where status in ('claimed','dispatching','running') and lease_until < now()`
  );
  for (const job of expired.rows) {
    if (!job.dispatched_at) {
      if (Number(job.attempt) < MAX_ATTEMPTS) {
        await pool.query(`update jobs set status = 'queued', next_run_at = now(), lease_until = null where id = $1`, [job.id]);
        log('recover_requeue', { jobId: job.id });
      } else {
        await pool.query(`update jobs set status = 'failed', finished_at = now(), error_code = 'upstreamError', error_message = '领取后未外发即失联' where id = $1`, [job.id]);
      }
    } else {
      await pool.query(
        `update jobs set status = 'unknown', lease_until = null, error_code = 'unknown',
                          error_message = 'Worker 失联且供应商无可靠幂等或查单能力', usage_source = 'unknown'
          where id = $1`,
        [job.id]
      );
      log('recover_unknown', { jobId: job.id });
    }
  }

  const persisting = await pool.query<any>(`select id, attempt from jobs where status = 'persisting' and staged_results is not null`);
  for (const job of persisting.rows) {
    if (inFlight.has(job.id)) continue;
    inFlight.add(job.id);
    void commitResults(job.id, Number(job.attempt), null, null, '1.0.0')
      .catch((e) => log('recover_persist_error', { jobId: job.id, message: (e as Error).message }))
      .finally(() => inFlight.delete(job.id));
  }
}

async function heartbeat(): Promise<void> {
  await pool
    .query(
      `insert into worker_heartbeats (worker_id, beat_at, info) values ($1, now(), $2)
       on conflict (worker_id) do update set beat_at = now(), info = excluded.info`,
      [workerId, JSON.stringify({ inFlight: inFlight.size, concurrency: cfg.workerConcurrency })]
    )
    .catch(() => undefined);
}

let stopping = false;

async function loop(): Promise<void> {
  await heartbeat();
  while (!stopping) {
    const claimed = await claim();
    for (const job of claimed) {
      if (inFlight.has(job.id)) continue;
      inFlight.add(job.id);
      void runJob(job.id, job.attempt)
        .catch((e) => log('job_error', { jobId: job.id, message: (e as Error).message }))
        .finally(() => inFlight.delete(job.id));
    }
    await new Promise((r) => setTimeout(r, claimed.length > 0 ? 200 : 1000));
  }
}

const hb = setInterval(() => void heartbeat(), 10_000);
const rec = setInterval(() => void recover(), 15_000);
hb.unref?.();
rec.unref?.();

const shutdown = async () => {
  stopping = true;
  clearInterval(hb);
  clearInterval(rec);
  await pool.end();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());

log('worker_started', { concurrency: cfg.workerConcurrency });
void loop().catch((e) => {
  log('loop_error', { message: (e as Error).message });
});
