import type { FeishuSettings, SaveFeishu } from '@aiw/contracts';
import { err } from '@aiw/domain';
import type { AppContext } from '../context.js';
import { decryptSecret, encryptSecret } from '../crypto.js';
import { checkAppCredentials, FEISHU_CALLBACK } from '../auth/feishu.js';

const SETTING = 'login.feishu';
type Stored = { appId: string; tenantKey: string; enabled: boolean; keyId: string; ciphertext: string; nonce: string; tag: string };

export async function getFeishu(ctx: AppContext) {
  const result = await ctx.pool.query<{ value: Stored }>('select value from system_state where key = $1', [SETTING]);
  const row = result.rows[0]?.value;
  if (!row) return { ...ctx.cfg.feishu, stored: false };
  const appSecret = decryptSecret({
    ciphertext: Buffer.from(row.ciphertext, 'base64'), nonce: Buffer.from(row.nonce, 'base64'), tag: Buffer.from(row.tag, 'base64')
  }, ctx.cfg.providerMasterKey, row.keyId);
  return { appId: row.appId, tenantKey: row.tenantKey, appSecret, configured: row.enabled, stored: true };
}

export async function describeFeishu(ctx: AppContext): Promise<FeishuSettings> {
  const config = await getFeishu(ctx);
  return {
    appId: config.appId, tenantKey: config.tenantKey, enabled: config.configured,
    secretConfigured: Boolean(config.appSecret), callbackUrl: ctx.cfg.publicOrigin + FEISHU_CALLBACK,
    source: config.stored ? 'database' : config.appId ? 'environment' : 'none'
  };
}

export async function saveFeishu(ctx: AppContext, actorId: string, body: SaveFeishu) {
  const current = await getFeishu(ctx);
  const appSecret = body.appSecret ?? (current.appId === body.appId ? current.appSecret : '');
  if (!appSecret) throw err.unprocessable('首次配置或更换 App ID 时需要填写 App Secret');
  if (body.tenantKey === 'dev-tenant') throw err.unprocessable('请填写飞书企业的 Tenant Key');
  if (body.enabled) await checkAppCredentials({ ...body, appSecret, configured: true });
  const enc = encryptSecret(appSecret, ctx.cfg.providerMasterKey, 'feishu:' + ctx.cfg.keyId);
  const value: Stored = {
    appId: body.appId, tenantKey: body.tenantKey, enabled: body.enabled,
    keyId: enc.keyId, ciphertext: enc.ciphertext.toString('base64'),
    nonce: enc.nonce.toString('base64'), tag: enc.tag.toString('base64')
  };
  await ctx.pool.query(
    `with saved as (
       insert into system_state (key, value) values ($1,$2)
       on conflict (key) do update set value = excluded.value, updated_at = now()
       returning key
     ) insert into audit_logs (actor_id, action, resource_type, resource_id, redacted_diff)
       select $3, 'auth.feishu.configure', 'system_state', key, $4 from saved`,
    [SETTING, JSON.stringify(value), actorId, JSON.stringify({ enabled: body.enabled, secretChanged: Boolean(body.appSecret) })]
  );
  return describeFeishu(ctx);
}
