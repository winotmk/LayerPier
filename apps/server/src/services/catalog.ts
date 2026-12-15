import type { CatalogModel, CatalogResponse, ModelCapabilities, Protocol } from '@aiw/contracts';
import type { AppContext } from '../context.js';

export interface ModelRow {
  model_id: string;
  alias: string;
  channel_id: string;
  channel_name: string;
  protocol: Protocol;
  external_id: string;
  capabilities: ModelCapabilities;
  defaults: Record<string, unknown>;
  price: { amount: string; currency: string; unit: 'image' | 'request' } | null;
  revision_id: string;
  sort: number;
  enabled: boolean;
  published: boolean;
  channel_enabled: boolean;
  adapter_version: string;
}

export const MODEL_SELECT = `
  select m.id as model_id, coalesce(mr.alias, m.alias) as alias, m.enabled, m.published, m.sort,
         c.id as channel_id, c.name as channel_name, c.enabled as channel_enabled,
         cr.protocol, mr.external_id, mr.capabilities, mr.defaults, mr.price, mr.id as revision_id, mr.adapter_version
    from models m
    join channels c on c.id = m.channel_id
    join channel_revisions cr on cr.channel_id = c.id and cr.revision = c.current_revision
    join model_revisions mr on mr.id = m.current_revision
`;

const TRANSFER_NOTE: Record<string, string> = {
  'openai-images': '提示词与参考图将发送到该渠道配置的服务地址',
  gemini: '提示词与参考图将发送到该渠道配置的 Gemini 接口',
  'minimax-h3-image': '提示词与参考图将发送到 MiniMax 图像服务',
  mock: '仅开发与测试使用的模拟服务，不会产生真实费用'
};

export function toCatalogModel(row: ModelRow): CatalogModel {
  return {
    id: row.model_id,
    alias: row.alias,
    channelId: row.channel_id,
    channelName: row.channel_name,
    protocol: row.protocol,
    externalId: row.external_id,
    capabilities: row.capabilities,
    defaults: row.defaults as CatalogModel['defaults'],
    price: row.price,
    dataTransferNote: TRANSFER_NOTE[row.protocol] ?? '',
    revisionId: row.revision_id,
    sort: row.sort
  };
}

export async function getDefaultModelId(ctx: AppContext, userId: string): Promise<string | null> {
  const result = await ctx.pool.query<{ default_model_id: string | null }>(
    'select default_model_id from users where id = $1', [userId]
  );
  return result.rows[0]?.default_model_id ?? null;
}

/** 用户可见的模型目录：仅已发布、启用且渠道启用的模型。 */
export async function getCatalog(ctx: AppContext): Promise<CatalogResponse> {
  const res = await ctx.pool.query<ModelRow>(
    `${MODEL_SELECT}
      where m.published = true and m.enabled = true and c.enabled = true
      order by m.sort, m.alias`
  );
  const revRes = await ctx.pool.query<{ updated_at: Date }>(
    'select max(updated_at) as updated_at from models'
  );
  const revision = (revRes.rows[0]?.updated_at ?? new Date(0)).toISOString();
  return { revision, models: res.rows.map(toCatalogModel) };
}

export async function getModelForNode(ctx: AppContext, modelId: string): Promise<ModelRow | null> {
  const res = await ctx.pool.query<ModelRow>(`${MODEL_SELECT} where m.id = $1`, [modelId]);
  return res.rows[0] ?? null;
}
