import { randomUUID } from 'node:crypto';
import type { AdminChannel, AdminHealth, AdminModel, AdminUser, AuditEntry, ModelCapabilities, Protocol } from '@aiw/contracts';
import type { ChannelConfig } from '@aiw/providers';
import { ChannelLimitsSchema, CreateChannelSchema, CreateModelSchema, ModelCapabilitiesSchema, PatchAdminUserSchema, PatchChannelSchema, PatchModelSchema, ResolveJobSchema, SetSecretSchema } from '@aiw/contracts';
import { err } from '@aiw/domain';
import { getAdapter, MINIMAX_H3_TIMEOUT_MS } from '@aiw/providers';
import { currentMigrationVersion } from '@aiw/db';
import type { AppContext } from '../context.js';
import { decryptSecret, encryptSecret } from '../crypto.js';
import { parse, type AuthContext } from '../http.js';
import { MODEL_SELECT, type ModelRow } from './catalog.js';
import { revokeAllUserSessions } from '../auth/session.js';
import { mapJob } from './jobs.js';
import type { Queryable } from './mappers.js';

export function assertAdmin(auth: AuthContext): void {
  if (auth.platformRole !== 'admin') throw err.forbidden('仅平台管理员可访问管理后台');
}

export async function writeAudit(
  ctx: AppContext,
  actorId: string | null,
  action: string,
  resourceType: string,
  resourceId: string | null,
  diff: Record<string, unknown> = {},
  traceId?: string
): Promise<void> {
  await ctx.pool.query(
    `insert into audit_logs (actor_id, action, resource_type, resource_id, redacted_diff, trace_id)
     values ($1,$2,$3,$4,$5,$6)`,
    [actorId, action, resourceType, resourceId, JSON.stringify(diff), traceId ?? null]
  );
}

/** 磁盘状态：剩余小于 15% 告警，小于 5% 暂停新上传与生成。 */
export async function diskState(ctx: AppContext): Promise<{ free: number | null; total: number | null; level: 'ok' | 'low' | 'critical' }> {
  const space = await ctx.storage.freeSpace();
  if (!space || space.total === 0) return { free: null, total: null, level: 'ok' };
  const ratio = space.free / space.total;
  return { free: space.free, total: space.total, level: ratio < 0.05 ? 'critical' : ratio < 0.15 ? 'low' : 'ok' };
}

export async function listChannels(ctx: AppContext): Promise<AdminChannel[]> {
  const res = await ctx.pool.query<any>(
    `select c.*, cr.protocol, cr.base_url, cr.limits, s.updated_at as secret_updated_at
       from channels c
       join channel_revisions cr on cr.channel_id = c.id and cr.revision = c.current_revision
       left join secrets s on s.channel_id = c.id
      order by c.created_at`
  );
  return res.rows.map(mapChannel);
}

function mapChannel(r: any): AdminChannel {
  return {
    id: r.id,
    name: r.name,
    protocol: r.protocol,
    baseUrl: r.base_url,
    enabled: r.enabled,
    limits: { timeoutMs: 180000, concurrency: 2, requestsPerMinute: 30, ...(r.limits ?? {}) },
    secretConfigured: Boolean(r.secret_updated_at),
    secretUpdatedAt: r.secret_updated_at ? new Date(r.secret_updated_at).toISOString() : null,
    lastCheckAt: r.last_check_at ? new Date(r.last_check_at).toISOString() : null,
    lastCheckOk: r.last_check_ok ?? null,
    lastCheckMessage: r.last_check_message ?? null,
    revision: Number(r.current_revision),
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString()
  };
}

export async function createChannel(ctx: AppContext, auth: AuthContext, raw: unknown): Promise<AdminChannel> {
  assertAdmin(auth);
  const body = parse(CreateChannelSchema, raw);
  const timeoutMs = body.protocol === 'minimax-h3-image' ? MINIMAX_H3_TIMEOUT_MS : 180000;
  const client = await ctx.pool.connect();
  try {
    await client.query('begin');
    const ch = await client.query<{ id: string }>(
      'insert into channels (name, enabled, current_revision) values ($1, true, 1) returning id',
      [body.name]
    );
    const id = ch.rows[0]!.id;
    await client.query(
      `insert into channel_revisions (channel_id, revision, protocol, base_url, limits, created_by)
       values ($1, 1, $2, $3, $4, $5)`,
      [id, body.protocol, body.baseUrl, JSON.stringify({ timeoutMs, concurrency: 2, requestsPerMinute: 30, ...(body.limits ?? {}) }), auth.userId]
    );
    await client.query('commit');
    await writeAudit(ctx, auth.userId, 'channel.create', 'channel', id, { protocol: body.protocol, baseUrl: body.baseUrl });
    const list = await listChannels(ctx);
    return list.find((c) => c.id === id)!;
  } catch (e) {
    await client.query('rollback').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

/** 地址或协议变更生成新修订，并要求重新授权密钥。 */
export async function patchChannel(ctx: AppContext, auth: AuthContext, id: string, raw: unknown): Promise<AdminChannel> {
  assertAdmin(auth);
  const body = parse(PatchChannelSchema, raw);
  const client = await ctx.pool.connect();
  try {
    await client.query('begin');
    const cur = await client.query<any>(
      `select c.*, cr.protocol, cr.base_url, cr.limits from channels c
         join channel_revisions cr on cr.channel_id = c.id and cr.revision = c.current_revision
        where c.id = $1 for update of c`,
      [id]
    );
    const row = cur.rows[0];
    if (!row) throw err.notFound('渠道不存在');

    const addressChanged = (body.baseUrl !== undefined && body.baseUrl !== row.base_url) || false;
    const limits = { timeoutMs: 180000, concurrency: 2, requestsPerMinute: 30, ...(row.limits ?? {}), ...(body.limits ?? {}) };

    if (addressChanged) {
      const rev = Number(row.current_revision) + 1;
      await client.query(
        `insert into channel_revisions (channel_id, revision, protocol, base_url, limits, created_by)
         values ($1,$2,$3,$4,$5,$6)`,
        [id, rev, row.protocol, body.baseUrl, JSON.stringify(limits), auth.userId]
      );
      await client.query('update channels set current_revision = $2, updated_at = now() where id = $1', [id, rev]);
      // 旧凭据不得自动发送到新目标
      await client.query('delete from secrets where channel_id = $1', [id]);
    } else if (body.limits) {
      await client.query('update channel_revisions set limits = $2 where channel_id = $1 and revision = $3', [id, JSON.stringify(limits), row.current_revision]);
    }

    await client.query(
      `update channels set name = coalesce($2, name), enabled = coalesce($3, enabled), updated_at = now() where id = $1`,
      [id, body.name ?? null, body.enabled ?? null]
    );
    await client.query('commit');
    await writeAudit(ctx, auth.userId, 'channel.update', 'channel', id, {
      addressChanged,
      enabled: body.enabled,
      secretCleared: addressChanged
    });
    const list = await listChannels(ctx);
    return list.find((c) => c.id === id)!;
  } catch (e) {
    await client.query('rollback').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

export async function setChannelSecret(ctx: AppContext, auth: AuthContext, id: string, raw: unknown): Promise<void> {
  assertAdmin(auth);
  const body = parse(SetSecretSchema, raw);
  await storeChannelSecret(ctx, ctx.pool, id, body.secret);
  await writeAudit(ctx, auth.userId, 'channel.secret.rotate', 'channel', id, { keyId: ctx.cfg.keyId });
}

export async function storeChannelSecret(ctx: AppContext, q: Queryable, id: string, secret: string) {
  const enc = encryptSecret(secret, ctx.cfg.providerMasterKey, ctx.cfg.keyId);
  const res = await q.query(
    `insert into secrets (channel_id, key_id, ciphertext, nonce, tag, updated_at)
     values ($1,$2,$3,$4,$5, now())
     on conflict (channel_id) do update set key_id = excluded.key_id, ciphertext = excluded.ciphertext,
       nonce = excluded.nonce, tag = excluded.tag, updated_at = now()`,
    [id, enc.keyId, enc.ciphertext, enc.nonce, enc.tag]
  );
  if (!res.rowCount) throw err.notFound('渠道不存在');
}

export async function loadChannelConfigForCheck(ctx: AppContext, channelId: string) {
  const res = await ctx.pool.query<any>(
    `select c.id, c.name, cr.protocol, cr.base_url, cr.limits, s.ciphertext, s.nonce, s.tag, s.key_id
       from channels c
       join channel_revisions cr on cr.channel_id = c.id and cr.revision = c.current_revision
       left join secrets s on s.channel_id = c.id
      where c.id = $1`,
    [channelId]
  );
  const row = res.rows[0];
  if (!row) throw err.notFound('渠道不存在');
  const secret = row.ciphertext ? decryptSecret({ ciphertext: row.ciphertext, nonce: row.nonce, tag: row.tag }, ctx.cfg.providerMasterKey, row.key_id) : null;
  return { id: row.id, name: row.name, protocol: row.protocol, baseUrl: row.base_url, secret, timeoutMs: Number(row.limits?.timeoutMs ?? 180000) };
}

/** 不计费配置检查：验证地址与鉴权配置。 */
export async function checkChannel(ctx: AppContext, auth: AuthContext, id: string): Promise<{ ok: boolean; message: string }> {
  assertAdmin(auth);
  const cfg = await loadChannelConfigForCheck(ctx, id);
  const adapter = getAdapter(ctx.adapters, cfg.protocol);
  const result = await adapter.checkConfig(cfg, AbortSignal.timeout(20000));
  await ctx.pool.query(
    'update channels set last_check_at = now(), last_check_ok = $2, last_check_message = $3, updated_at = now() where id = $1',
    [id, result.ok, result.message]
  );
  await writeAudit(ctx, auth.userId, 'channel.check', 'channel', id, { ok: result.ok });
  return result;
}

/** 协议支持时读取候选模型列表；清单不代表真实能力，必须由管理员验证。 */
export async function listChannelModels(ctx: AppContext, auth: AuthContext, channelId: string): Promise<string[]> {
  assertAdmin(auth);
  const cfg = await loadChannelConfigForCheck(ctx, channelId);
  const adapter = getAdapter(ctx.adapters, cfg.protocol);
  return adapter.listModels(cfg, AbortSignal.timeout(20000));
}

export async function listModels(ctx: AppContext): Promise<AdminModel[]> {
  const res = await ctx.pool.query<any>(
    `select m.*, c.name as channel_name, cr.protocol,
            mr.id as revision_id, mr.revision, mr.external_id, mr.capabilities, mr.defaults, mr.price,
            (select count(*) from nodes n where n.model_id = m.id) as refs,
            (select count(*) from jobs j where j.model_revision_id = mr.id) as job_refs
       from models m
       join channels c on c.id = m.channel_id
       join channel_revisions cr on cr.channel_id = c.id and cr.revision = c.current_revision
       left join model_revisions mr on mr.id = m.current_revision
      order by m.sort, m.alias`
  );
  return res.rows.map((r: any) => ({
    id: r.id,
    channelId: r.channel_id,
    channelName: r.channel_name,
    protocol: r.protocol,
    alias: r.alias,
    externalId: r.external_id ?? '',
    enabled: r.enabled,
    published: r.published,
    sort: Number(r.sort),
    capabilities: r.capabilities ?? emptyCaps(),
    defaults: r.defaults ?? {},
    price: r.price ?? null,
    revisionId: r.revision_id ?? '',
    revision: Number(r.revision ?? 0),
    referenced: Number(r.refs) > 0 || Number(r.job_refs) > 0,
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString()
  }));
}

function emptyCaps(): ModelCapabilities {
  return {
    textToImage: false,
    imageToImage: false,
    maxReferenceImages: 0,
    allowedFormats: ['png'],
    sizes: [],
    quality: [],
    maxOutputs: 1,
    supportsSeed: false,
    supportsNegativePrompt: false,
    supportsTransparentBackground: false,
    requiresExactSize: false,
    fitPolicy: 'scale'
  };
}

/** 能力必须落在适配器可实现范围内。 */
function validateCapsAgainstAdapter(ctx: AppContext, protocol: Protocol, caps: ModelCapabilities): void {
  const limits = getAdapter(ctx.adapters, protocol).limits();
  const issues: string[] = [];
  if (caps.textToImage && !limits.supportsTextToImage) issues.push('该协议适配器不支持文生图');
  if (caps.imageToImage && !limits.supportsImageToImage) issues.push('该协议适配器不支持参考图');
  if (caps.maxReferenceImages > limits.maxReferenceImages) issues.push(`参考图上限超过适配器能力 ${limits.maxReferenceImages}`);
  if (caps.maxOutputs > limits.maxOutputs) issues.push(`单次输出上限超过适配器能力 ${limits.maxOutputs}`);
  if (caps.supportsSeed && !limits.supportsSeed) issues.push('该协议适配器不支持 seed');
  if (caps.supportsNegativePrompt && !limits.supportsNegativePrompt) issues.push('该协议适配器不支持负面提示词');
  if (caps.supportsTransparentBackground && !limits.supportsTransparentBackground) issues.push('该协议适配器不支持透明背景');
  const allowedSizes = new Set(limits.sizeOptions.map((s) => s.id));
  for (const s of caps.sizes) if (!allowedSizes.has(s.id)) issues.push(`尺寸 ${s.id} 不在该协议适配器支持范围内`);
  const allowedFormats = new Set(limits.allowedFormats);
  for (const f of caps.allowedFormats) if (!allowedFormats.has(f)) issues.push(`格式 ${f} 不在该协议适配器支持范围内`);
  if (issues.length) throw err.unprocessable(issues.join('；'), { fieldErrors: issues.map((m) => ({ field: 'capabilities', message: m })) });
}

export async function createModel(ctx: AppContext, auth: AuthContext, raw: unknown): Promise<{ id: string }> {
  assertAdmin(auth);
  const body = parse(CreateModelSchema, raw);
  const ch = await ctx.pool.query<any>(
    `select c.id, cr.protocol from channels c join channel_revisions cr on cr.channel_id = c.id and cr.revision = c.current_revision where c.id = $1`,
    [body.channelId]
  );
  if (!ch.rows[0]) throw err.notFound('渠道不存在');
  validateCapsAgainstAdapter(ctx, ch.rows[0].protocol, body.capabilities);

  const client = await ctx.pool.connect();
  try {
    await client.query('begin');
    const m = await client.query<{ id: string }>(
      'insert into models (channel_id, alias, enabled, published, sort) values ($1,$2,true,false,$3) returning id',
      [body.channelId, body.alias, body.sort ?? 100]
    );
    await client.query(
      `insert into model_revisions (model_id, revision, alias, external_id, capabilities, defaults, price, created_by)
       values ($1, 1, $2, $3, $4, $5, $6, $7)`,
      [m.rows[0]!.id, body.alias, body.externalId, JSON.stringify(body.capabilities), JSON.stringify(body.defaults ?? {}), body.price ? JSON.stringify(body.price) : null, auth.userId]
    );
    await client.query('commit');
    await writeAudit(ctx, auth.userId, 'model.create', 'model', m.rows[0]!.id, { alias: body.alias, externalId: body.externalId });
    return { id: m.rows[0]!.id };
  } catch (e) {
    await client.query('rollback').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

/** 修改模型会生成新的不可变修订，发布前不影响线上目录。 */
export async function patchModel(ctx: AppContext, auth: AuthContext, id: string, raw: unknown): Promise<void> {
  assertAdmin(auth);
  const body = parse(PatchModelSchema, raw);
  const cur = await ctx.pool.query<any>(
    `select m.*, cr.protocol from models m
       join channels c on c.id = m.channel_id
       join channel_revisions cr on cr.channel_id = c.id and cr.revision = c.current_revision
      where m.id = $1`,
    [id]
  );
  const model = cur.rows[0];
  if (!model) throw err.notFound('模型不存在');

  const latest = await ctx.pool.query<any>('select * from model_revisions where model_id = $1 order by revision desc limit 1', [id]);
  const last = latest.rows[0];
  const caps = body.capabilities ?? last?.capabilities;
  if (caps) validateCapsAgainstAdapter(ctx, model.protocol, caps);

  const client = await ctx.pool.connect();
  try {
    await client.query('begin');
    await client.query(
      `update models set alias = coalesce($2, alias), enabled = coalesce($3, enabled), sort = coalesce($4, sort), updated_at = now() where id = $1`,
      [id, body.alias ?? null, body.enabled ?? null, body.sort ?? null]
    );
    if (body.capabilities || body.defaults || body.price !== undefined || body.externalId) {
      const rev = Number(last?.revision ?? 0) + 1;
      await client.query(
        `insert into model_revisions (model_id, revision, alias, external_id, capabilities, defaults, price, created_by)
         values ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          id,
          rev,
          body.alias ?? last.alias ?? model.alias,
          body.externalId ?? last.external_id,
          JSON.stringify(caps),
          JSON.stringify(body.defaults ?? last.defaults ?? {}),
          body.price !== undefined ? (body.price ? JSON.stringify(body.price) : null) : last.price,
          auth.userId
        ]
      );
    }
    await client.query('commit');
    await writeAudit(ctx, auth.userId, 'model.update', 'model', id, { alias: body.alias, enabled: body.enabled });
    if (body.enabled === false) ctx.hub.catalogChanged(new Date().toISOString());
  } catch (e) {
    await client.query('rollback').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

export async function publishModel(ctx: AppContext, auth: AuthContext, id: string): Promise<{ revisionId: string }> {
  assertAdmin(auth);
  const latest = await ctx.pool.query<any>('select * from model_revisions where model_id = $1 order by revision desc limit 1', [id]);
  const rev = latest.rows[0];
  if (!rev) throw err.unprocessable('模型没有可发布的修订');
  await ctx.pool.query('update models set current_revision = $2, published = true, updated_at = now() where id = $1', [id, rev.id]);
  await writeAudit(ctx, auth.userId, 'model.publish', 'model', id, { revisionId: rev.id, revision: rev.revision });
  ctx.hub.catalogChanged(new Date().toISOString());
  return { revisionId: rev.id };
}

/** 模型测试：区分不计费配置检查与可能计费的真实试生成。 */
export async function testModel(ctx: AppContext, auth: AuthContext, id: string, raw: unknown): Promise<{ ok: boolean; paid: boolean; message: string; width?: number; height?: number; durationMs: number }> {
  assertAdmin(auth);
  const body = parse((await import('@aiw/contracts')).ModelTestSchema, raw);
  const modelRes = await ctx.pool.query<any>(
    `select m.*, c.name as channel_name, cr.protocol, mr.external_id, mr.capabilities, mr.id as revision_id
       from models m join channels c on c.id = m.channel_id
       join channel_revisions cr on cr.channel_id = c.id and cr.revision = c.current_revision
       join model_revisions mr on mr.model_id = m.id
      where m.id = $1 order by mr.revision desc limit 1`,
    [id]
  );
  const model = modelRes.rows[0];
  if (!model) throw err.notFound('模型不存在');

  const cfg = await loadChannelConfigForCheck(ctx, model.channel_id);
  const adapter = getAdapter(ctx.adapters, cfg.protocol);
  const started = Date.now();

  if (!body.paidConfirmed) {
    const check = await adapter.checkConfig(cfg, AbortSignal.timeout(20000));
    await ctx.pool.query(
      `insert into model_test_runs (model_id, actor_id, prompt, paid, ok, duration_ms, message)
       values ($1,$2,$3,false,$4,$5,$6)`,
      [id, auth.userId, body.prompt, check.ok, Date.now() - started, check.message]
    );
    return { ok: check.ok, paid: false, message: check.message, durationMs: Date.now() - started };
  }

  if (body.imageFileId) {
    const f = await ctx.pool.query('select id from files where id = $1', [body.imageFileId]);
    if (!f.rows[0]) throw err.unprocessable('测试参考图不存在');
  }

  try {
    const result = await adapter.generate(cfg, {
      jobId: randomUUID(),
      idempotencyKey: randomUUID(),
      externalModelId: model.external_id,
      capabilities: model.capabilities,
      params: { prompt: body.prompt, count: 1 },
      images: [],
      timeoutMs: cfg.timeoutMs,
      signal: AbortSignal.timeout(cfg.timeoutMs)
    });
    const img = result.images[0]!;
    const { processImage } = await import('@aiw/storage');
    const processed = await processImage(img.data);
    await ctx.pool.query(
      `insert into model_test_runs (model_id, actor_id, prompt, paid, ok, duration_ms, width, height, message, request_digest)
       values ($1,$2,$3,true,true,$4,$5,$6,$7,$8)`,
      [id, auth.userId, body.prompt, Date.now() - started, processed.width, processed.height, '试生成成功', result.upstreamId]
    );
    await writeAudit(ctx, auth.userId, 'model.test.paid', 'model', id, { width: processed.width, height: processed.height });
    return { ok: true, paid: true, message: '试生成成功', width: processed.width, height: processed.height, durationMs: Date.now() - started };
  } catch (e) {
    const message = (e as Error).message;
    await ctx.pool.query(
      `insert into model_test_runs (model_id, actor_id, prompt, paid, ok, duration_ms, error_category, message)
       values ($1,$2,$3,true,false,$4,$5,$6)`,
      [id, auth.userId, body.prompt, Date.now() - started, (e as { category?: string }).category ?? 'unknown', message]
    );
    return { ok: false, paid: true, message, durationMs: Date.now() - started };
  }
}

export async function listUsers(ctx: AppContext): Promise<AdminUser[]> {
  const res = await ctx.pool.query<any>('select * from users order by created_at');
  return res.rows.map((r: any) => ({
    id: r.id,
    displayName: r.display_name,
    avatarUrl: r.avatar_url ?? null,
    accountTag: r.account_tag,
    platformRole: r.platform_role,
    disabledAt: r.disabled_at ? new Date(r.disabled_at).toISOString() : null,
    dailyImageLimit: r.daily_image_limit ?? null,
    lastLoginAt: r.last_login_at ? new Date(r.last_login_at).toISOString() : null,
    createdAt: new Date(r.created_at).toISOString()
  }));
}

export async function patchUser(ctx: AppContext, auth: AuthContext, id: string, raw: unknown): Promise<void> {
  assertAdmin(auth);
  const body = parse(PatchAdminUserSchema, raw);
  const target = await ctx.pool.query<any>('select * from users where id = $1', [id]);
  const user = target.rows[0];
  if (!user) throw err.notFound('用户不存在');

  if (body.platformRole === 'member' && user.platform_role === 'admin') {
    const admins = await ctx.pool.query("select count(*)::int as c from users where platform_role = 'admin' and disabled_at is null");
    if (Number(admins.rows[0].c) <= 1) throw err.unprocessable('不能停用或降级最后一个管理员');
  }
  if (body.disabled === true) {
    if (user.platform_role === 'admin') {
      const admins = await ctx.pool.query("select count(*)::int as c from users where platform_role = 'admin' and disabled_at is null");
      if (Number(admins.rows[0].c) <= 1) throw err.unprocessable('不能停用最后一个管理员');
    }
    const owned = await ctx.pool.query('select count(*)::int as c from projects where owner_id = $1 and deleted_at is null', [id]);
    if (Number(owned.rows[0].c) > 0) throw err.unprocessable('该用户仍是项目所有者，请先转移项目');
  }

  await ctx.pool.query(
    `update users set platform_role = coalesce($2, platform_role),
                       daily_image_limit = case when $3::boolean then $4::int else daily_image_limit end,
                       disabled_at = case when $5::boolean is null then disabled_at when $5 then now() else null end,
                       updated_at = now()
      where id = $1`,
    [id, body.platformRole ?? null, body.dailyImageLimit !== undefined, body.dailyImageLimit ?? null, body.disabled ?? null]
  );

  if (body.disabled === true) {
    await revokeAllUserSessions(ctx, id);
    await ctx.pool.query('delete from node_leases where user_id = $1', [id]);
  }
  await writeAudit(ctx, auth.userId, 'user.update', 'user', id, {
    platformRole: body.platformRole,
    disabled: body.disabled,
    dailyImageLimit: body.dailyImageLimit
  });
}

export async function listAdminJobs(ctx: AppContext, filters: { status?: string; userId?: string; projectId?: string; limit: number }) {
  const params: unknown[] = [];
  const conds: string[] = [];
  if (filters.status) {
    params.push(filters.status);
    conds.push(`j.status = $${params.length}`);
  }
  if (filters.userId) {
    params.push(filters.userId);
    conds.push(`j.user_id = $${params.length}`);
  }
  if (filters.projectId) {
    params.push(filters.projectId);
    conds.push(`j.project_id = $${params.length}`);
  }
  params.push(filters.limit);
  const res = await ctx.pool.query<any>(
    `select j.*, u.display_name as user_name,
            coalesce((select array_agg(v.id order by v.output_index) from versions v where v.job_id = j.id), '{}') as result_version_ids,
            coalesce((select count(*) from versions v where v.job_id = j.id), 0) as settled_images
       from jobs j join users u on u.id = j.user_id
      ${conds.length ? 'where ' + conds.join(' and ') : ''}
      order by j.created_at desc limit $${params.length}`,
    params
  );
  return res.rows.map(mapJob);
}

/** 处理未知结果：必须写明依据并记审计。 */
export async function resolveJob(ctx: AppContext, auth: AuthContext, id: string, raw: unknown): Promise<{ status: string }> {
  assertAdmin(auth);
  const body = parse(ResolveJobSchema, raw);
  const job = await ctx.pool.query<any>('select * from jobs where id = $1', [id]);
  const row = job.rows[0];
  if (!row) throw err.notFound('任务不存在');
  if (row.status !== 'unknown') throw err.conflict('只有结果待核对的任务可以处理');

  const status = body.action === 'markFailed' ? 'failed' : body.action === 'abandon' ? 'abandoned' : 'succeeded';
  if (status === 'succeeded') {
    const versions = await ctx.pool.query('select count(*)::int as c from versions where job_id = $1', [id]);
    if (Number(versions.rows[0].c) === 0) throw err.unprocessable('没有已入库的结果，无法标记为成功');
  }

  await ctx.pool.query(
    `update jobs set status = $2, finished_at = now(), error_message = $3, usage_source = case when $2 = 'succeeded' then usage_source else 'unknown' end
      where id = $1`,
    [id, status, body.reason]
  );
  if (status !== 'succeeded') {
    await ctx.pool.query('update quota_daily set reserved = greatest(0, reserved - $3) where user_id = $1 and day = $2', [row.user_id, row.snapshot?.day ?? new Date().toISOString().slice(0, 10), Number(row.requested_count)]);
  }
  await writeAudit(ctx, auth.userId, 'job.resolve', 'job', id, { action: body.action, reason: body.reason });
  return { status };
}

export async function usageSummary(ctx: AppContext, filters: { from?: string; to?: string; channelId?: string; userId?: string }) {
  const params: unknown[] = [];
  const conds: string[] = [];
  if (filters.from) {
    params.push(filters.from);
    conds.push(`j.created_at >= $${params.length}`);
  }
  if (filters.to) {
    params.push(filters.to);
    conds.push(`j.created_at <= $${params.length}`);
  }
  if (filters.channelId) {
    params.push(filters.channelId);
    conds.push(`j.channel_id = $${params.length}`);
  }
  if (filters.userId) {
    params.push(filters.userId);
    conds.push(`j.user_id = $${params.length}`);
  }
  const res = await ctx.pool.query<any>(
    `select j.user_id, u.display_name as user_name, j.project_id, j.channel_id, c.name as channel_name,
            j.snapshot->>'modelAlias' as model_alias, j.status, j.currency,
            count(*)::int as jobs,
            coalesce(sum(j.requested_count), 0)::int as requested_images,
            coalesce(sum((select count(*) from versions v where v.job_id = j.id)), 0)::int as succeeded_images,
            sum(j.estimated_amount) as estimated_amount,
            sum(j.reported_amount) as reported_amount,
            count(*) filter (where j.usage_source = 'unknown')::int as unknown_amount_jobs
       from jobs j
       join users u on u.id = j.user_id
       left join channels c on c.id = j.channel_id
      ${conds.length ? 'where ' + conds.join(' and ') : ''}
      group by j.user_id, u.display_name, j.project_id, j.channel_id, c.name, j.snapshot->>'modelAlias', j.status, j.currency
      order by jobs desc
      limit 200`,
    params
  );
  return res.rows.map((r) => ({
    userId: r.user_id,
    userName: r.user_name,
    projectId: r.project_id,
    channelId: r.channel_id,
    channelName: r.channel_name,
    modelAlias: r.model_alias,
    status: r.status,
    jobs: Number(r.jobs),
    requestedImages: Number(r.requested_images),
    succeededImages: Number(r.succeeded_images),
    estimatedAmount: r.estimated_amount ?? null,
    reportedAmount: r.reported_amount ?? null,
    unknownAmountJobs: Number(r.unknown_amount_jobs),
    currency: r.currency ?? null
  }));
}

export async function listAudit(ctx: AppContext, limit: number): Promise<AuditEntry[]> {
  const res = await ctx.pool.query<any>(
    `select a.*, u.display_name as actor_name from audit_logs a left join users u on u.id = a.actor_id
      order by a.created_at desc limit $1`,
    [limit]
  );
  return res.rows.map((r: any) => ({
    id: r.id,
    actorId: r.actor_id ?? null,
    actorName: r.actor_name ?? null,
    action: r.action,
    resourceType: r.resource_type,
    resourceId: r.resource_id ?? null,
    redactedDiff: r.redacted_diff ?? {},
    traceId: r.trace_id ?? null,
    createdAt: new Date(r.created_at).toISOString()
  }));
}

/** 备份脚本把完成时间写到备份目录，应用侧据此展示最近备份。 */
async function readBackupMarker(ctx: AppContext): Promise<string | null> {
  try {
    const { readFile } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const raw = await readFile(join(ctx.cfg.backupRoot, 'latest', 'backup.json'), 'utf8');
    const parsed = JSON.parse(raw) as { finishedAt?: string; createdAt?: string };
    return parsed.finishedAt ?? parsed.createdAt ?? null;
  } catch {
    return null;
  }
}

export async function healthSummary(ctx: AppContext): Promise<AdminHealth> {
  const [queue, oldest, worker, active, backup, migration] = await Promise.all([
    ctx.pool.query("select count(*)::int as c from jobs where status = 'queued'"),
    ctx.pool.query("select extract(epoch from (now() - min(next_run_at)))::int as age from jobs where status = 'queued'"),
    ctx.pool.query('select max(beat_at) as beat from worker_heartbeats'),
    ctx.pool.query("select count(*)::int as c from jobs where status in ('claimed','dispatching','running','persisting','unknown')"),
    ctx.pool.query("select value from system_state where key = 'lastBackup'"),
    currentMigrationVersion(ctx.pool)
  ]);
  const disk = await diskState(ctx);
  const beat = worker.rows[0]?.beat ? new Date(worker.rows[0].beat) : null;
  return {
    appVersion: ctx.cfg.appVersion,
    migrationVersion: migration,
    queueLength: Number(queue.rows[0]?.c ?? 0),
    oldestQueuedAgeSec: oldest.rows[0]?.age ?? null,
    workerHeartbeatAt: beat ? beat.toISOString() : null,
    workerAlive: beat ? Date.now() - beat.getTime() < 45_000 : false,
    dataVolumeFreeBytes: disk.free,
    dataVolumeTotalBytes: disk.total,
    diskWarning: disk.level,
    lastBackupAt: (backup.rows[0]?.value as { at?: string } | undefined)?.at ?? (await readBackupMarker(ctx)),
    uploadsPaused: disk.level === 'critical',
    activeJobs: Number(active.rows[0]?.c ?? 0)
  };
}

export async function channelModelRows(ctx: AppContext): Promise<ModelRow[]> {
  const res = await ctx.pool.query<ModelRow>(MODEL_SELECT);
  return res.rows;
}
