import { randomUUID } from 'node:crypto';
import type { SaveStudioModel, StudioModel } from '@aiw/contracts';
import { ModelCapabilitiesSchema, NANO_BANANA_3 } from '@aiw/contracts';
import { err } from '@aiw/domain';
import { assertAllowedUrl, getAdapter, MINIMAX_H3_TIMEOUT_MS, type ImageAdapter } from '@aiw/providers';
import type { AppContext } from '../context.js';
import type { AuthContext } from '../http.js';
import { storeChannelSecret } from './admin.js';
import { MODEL_SELECT, toCatalogModel } from './catalog.js';

export async function listStudioModels(ctx: AppContext): Promise<StudioModel[]> {
  const rows = await ctx.pool.query(
    `select catalog.*, cr.base_url, cr.revision, s.updated_at as secret_updated_at
       from (${MODEL_SELECT} where m.published and m.enabled and c.enabled) catalog
       join channels c on c.id = catalog.channel_id
       join channel_revisions cr on cr.channel_id = c.id and cr.revision = c.current_revision
       left join secrets s on s.channel_id = c.id
      order by catalog.sort, catalog.alias`
  );
  return rows.rows.map((row) => ({
    ...toCatalogModel(row),
    baseUrl: row.base_url,
    channelRevision: row.revision,
    secretConfigured: Boolean(row.secret_updated_at),
    secretUpdatedAt: row.secret_updated_at?.toISOString() ?? null
  }));
}

function defaultCapabilities(adapter: ImageAdapter, externalId: string) {
  const limits = adapter.limits();
  return ModelCapabilitiesSchema.parse({
    textToImage: limits.supportsTextToImage,
    imageToImage: limits.supportsImageToImage,
    maxReferenceImages: limits.maxReferenceImages,
    allowedFormats: limits.allowedFormats,
    sizes: limits.sizeOptions,
    quality: adapter.protocol === 'gemini' && externalId !== NANO_BANANA_3 ? [] : limits.qualityOptions,
    maxOutputs: limits.maxOutputs,
    supportsSeed: limits.supportsSeed,
    supportsNegativePrompt: limits.supportsNegativePrompt,
    supportsTransparentBackground: limits.supportsTransparentBackground
  });
}

/** 渠道、密钥、模型修订与发布一起提交，换密钥本身不产生新模型修订。 */
export async function saveStudioModel(ctx: AppContext, auth: AuthContext, body: SaveStudioModel) {
  const adapter = getAdapter(ctx.adapters, body.protocol);
  const mock = body.protocol === 'mock';
  if (mock && !ctx.cfg.allowLocalUpstream) throw err.unprocessable('模拟服务仅限开发环境');
  const baseUrl = body.baseUrl.replace(/\/+$/, '');
  try {
    const url = assertAllowedUrl(baseUrl, {
      allowedHosts: ctx.cfg.providerAllowedHosts,
      allowInsecureLocalhost: ctx.cfg.allowLocalUpstream
    }, { allowHttp: mock });
    if (url.username || url.password || url.search || url.hash) throw new Error('请填写纯 API 基础地址，密钥填在单独的输入框内');
  } catch (error) {
    throw err.unprocessable(error instanceof Error ? error.message : '请检查 API 地址');
  }
  if (body.protocol === 'minimax-h3-image') {
    const ids = await adapter.listModels({ id: '', name: '', protocol: body.protocol, baseUrl, secret: null, timeoutMs: 20000 }, AbortSignal.timeout(20000));
    if (!ids.includes(body.externalId)) throw err.unprocessable('请选择支持的 MiniMax H3 模型');
  }

  const client = await ctx.pool.connect();
  try {
    await client.query('begin');
    const res = await client.query(
      `select m.channel_id, m.current_revision, mr.alias, mr.external_id, mr.capabilities, mr.defaults, mr.price,
              cr.revision, cr.base_url, cr.protocol, cr.limits, s.channel_id is not null as configured
         from models m
         join channels c on c.id = m.channel_id
         join channel_revisions cr on cr.channel_id = c.id and cr.revision = c.current_revision
         join model_revisions mr on mr.id = m.current_revision
         left join secrets s on s.channel_id = c.id
        where m.id = $1 and m.published and m.enabled and c.enabled for update of m, c`,
      [body.id]
    );
    const current = res.rows[0];
    if (current?.current_revision !== body.revisionId || current?.revision !== body.channelRevision) {
      throw err.conflict('模型配置已更新，请重新打开设置');
    }
    if (current && current.protocol !== body.protocol) throw err.unprocessable('切换协议请添加新模型');
    const channelId: string = current?.channel_id ?? randomUUID();
    const addressChanged = current?.base_url.replace(/\/+$/, '') !== baseUrl;
    if (!mock && !body.secret && (addressChanged || !current?.configured)) {
      throw err.unprocessable('请为这个 API 地址输入密钥');
    }
    if (!current) {
      await client.query('insert into channels (id, name) values ($1, $2)', [channelId, new URL(baseUrl).hostname]);
      await client.query('insert into models (id, channel_id, alias) values ($1,$2,$3)', [body.id, channelId, body.alias]);
    }
    if (addressChanged) {
      const revision = (current?.revision ?? 0) + 1;
      const timeoutMs = body.protocol === 'minimax-h3-image' ? MINIMAX_H3_TIMEOUT_MS : 180000;
      const limits = current?.limits ?? { timeoutMs, concurrency: 2, requestsPerMinute: 30 };
      await client.query(
        `insert into channel_revisions (channel_id, revision, protocol, base_url, limits, created_by)
         values ($1,$2,$3,$4,$5,$6)`,
        [channelId, revision, body.protocol, baseUrl, JSON.stringify(limits), auth.userId]
      );
      await client.query('update channels set current_revision = $2 where id = $1', [channelId, revision]);
      await client.query('delete from secrets where channel_id = $1', [channelId]);
    }
    if (body.secret) await storeChannelSecret(ctx, client, channelId, body.secret);
    if (addressChanged || body.secret) {
      await client.query(
        'update channels set last_check_at = null, last_check_ok = null, last_check_message = null, updated_at = now() where id = $1',
        [channelId]
      );
    }
    if (!current || current.external_id !== body.externalId || current.alias !== body.alias || addressChanged) {
      const resetGemini = current?.protocol === 'gemini' && current.external_id !== body.externalId;
      const capabilities = !current || resetGemini ? defaultCapabilities(adapter, body.externalId) : current.capabilities;
      const defaults = !current || resetGemini ? { count: 1 } : current.defaults;
      const rev = await client.query(
        `insert into model_revisions (model_id, revision, alias, external_id, capabilities, defaults, price, adapter_version, created_by)
         select $1, coalesce(max(revision), 0) + 1, $2, $3, $4, $5, $6, $7, $8 from model_revisions where model_id = $1
         returning id`,
        [body.id, body.alias, body.externalId, JSON.stringify(capabilities),
          JSON.stringify(defaults), current?.price ?? null, adapter.adapterVersion, auth.userId]
      );
      await client.query(
        'update models set current_revision = $2, published = true, alias = $3, updated_at = now() where id = $1',
        [body.id, rev.rows[0].id, body.alias]
      );
    }
    await client.query(
      `insert into audit_logs (actor_id, action, resource_type, resource_id, redacted_diff)
       values ($1,'model.configure','model',$2,$3)`,
      [auth.userId, body.id, JSON.stringify({ channelId, addressChanged, secretChanged: Boolean(body.secret) })]
    );
    await client.query('commit');
  } catch (error) {
    await client.query('rollback');
    throw error;
  } finally {
    client.release();
  }
  ctx.hub.catalogChanged(new Date().toISOString());
}
