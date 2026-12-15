import { createHash } from 'node:crypto';
import { AppError, err } from '@aiw/domain';
import { digest, randomToken } from '../crypto.js';
import type { AppConfig } from '../config.js';
import type { AppContext } from '../context.js';

const AUTHORIZE_URL = 'https://accounts.feishu.cn/open-apis/authen/v1/authorize';
const TOKEN_URL = 'https://accounts.feishu.cn/oauth/v3/token';
const USER_INFO_URL = 'https://open.feishu.cn/open-apis/authen/v1/user_info';
const APP_TOKEN_URL = 'https://open.feishu.cn/open-apis/auth/v3/app_access_token/internal';
export const FEISHU_CALLBACK = '/api/v1/auth/feishu/callback';
export const STATE_COOKIE = 'aiw_feishu_state';
type Feishu = AppConfig['feishu'];

interface Identity {
  appId: string;
  tenantKey: string;
  openId: string;
  name: string;
  avatarUrl: string | null;
}

// 状态绑定当前浏览器的临时 Cookie 和发起请求时的应用，避免共享出口 IP 下的会话混用。
function bindingFor(browserNonce: string, feishu: Feishu, origin: string) {
  return digest(JSON.stringify([browserNonce, feishu.appId, feishu.tenantKey, origin]));
}

export async function createAuthState(ctx: AppContext, feishu: Feishu, returnPath: string) {
  const state = randomToken(32);
  const browserNonce = randomToken(32);
  const verifier = randomToken(48);
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const safePath = /^\/(projects|admin|p\/[a-fA-F0-9-]{36})(\?[^#]*)?$/.test(returnPath) ? returnPath : '/projects';
  const origin = ctx.cfg.publicOrigin;
  await ctx.pool.query(
    `insert into oauth_states (state_digest, binding, return_path, code_verifier, expires_at)
     values ($1,$2,$3,$4, now() + interval '5 minutes')`,
    [digest(state), bindingFor(browserNonce, feishu, origin), safePath, verifier]
  );
  const url = new URL(AUTHORIZE_URL);
  // 仅用于登录。user_info 的基础字段无需申请通讯录权限。
  url.search = new URLSearchParams({
    client_id: feishu.appId, response_type: 'code', redirect_uri: origin + FEISHU_CALLBACK,
    state, code_challenge: challenge, code_challenge_method: 'S256'
  }).toString();
  return { browserNonce, url: url.toString() };
}

export async function consumeAuthState(ctx: AppContext, feishu: Feishu, state: string, browserNonce?: string) {
  if (!browserNonce) throw err.forbidden('登录已过期，请在原浏览器重新发起登录');
  const res = await ctx.pool.query<{ return_path: string; code_verifier: string }>(
    `update oauth_states set used_at = now()
     where state_digest = $1 and binding = $2 and used_at is null and expires_at > now()
       and code_verifier is not null returning return_path, code_verifier`,
    [digest(state), bindingFor(browserNonce, feishu, ctx.cfg.publicOrigin)]
  );
  if (!res.rows[0]) throw err.badRequest('授权已过期、已使用或与当前浏览器不匹配，请重新登录');
  return res.rows[0];
}

// 仅使用固定的飞书地址。拒绝重定向，错误消息不携带上游返回的令牌或请求内容。
async function request<T extends { code?: number }>(url: string, init: RequestInit, prompt: string): Promise<T> {
  try {
    const res = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(15000) });
    const result = await res.json() as T;
    if (!res.ok || result.code !== 0) {
      const code = Number.isInteger(result.code) ? result.code : res.status;
      throw err.unprocessable(prompt + '（飞书错误码 ' + code + '）');
    }
    return result;
  } catch (e) {
    if (e instanceof AppError) throw e;
    throw err.unavailable('无法连接飞书，请检查服务器网络后重试');
  }
}

export async function checkAppCredentials(feishu: Feishu) {
  const data = await request<{ code: number; app_access_token?: string }>(APP_TOKEN_URL, {
    method: 'POST', headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ app_id: feishu.appId, app_secret: feishu.appSecret })
  }, '请核对自建应用的 App ID 和 App Secret');
  if (!data.app_access_token) throw err.unprocessable('飞书未返回自建应用凭证');
}

export async function exchangeCodeForProfile(feishu: Feishu, origin: string, code: string, verifier: string): Promise<Identity> {
  const token = await request<{ code: number; access_token?: string }>(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code', client_id: feishu.appId, client_secret: feishu.appSecret,
      code, redirect_uri: origin + FEISHU_CALLBACK, code_verifier: verifier
    })
  }, '飞书授权失败，请检查应用可用范围、回调地址及凭证');
  if (!token.access_token) throw err.unauthorized('飞书未返回用户令牌');
  const { data } = await request<{
    code: number;
    data?: { open_id?: string; name?: string; avatar_url?: string; tenant_key?: string };
  }>(USER_INFO_URL, { headers: { authorization: 'Bearer ' + token.access_token } }, '无法向飞书获取用户信息');
  if (!data?.open_id || !data.tenant_key) throw err.unauthorized('飞书未返回用户身份或企业标识');
  if (data.tenant_key !== feishu.tenantKey || data.tenant_key === 'dev-tenant') {
    throw err.forbidden('企业标识不符，请核对 Tenant Key 并使用该企业的飞书账号');
  }
  return { appId: feishu.appId, tenantKey: data.tenant_key, openId: data.open_id,
    name: data.name || '飞书用户', avatarUrl: data.avatar_url ?? null };
}

export async function upsertUser(ctx: AppContext, profile: Identity) {
  const res = await ctx.pool.query<{ id: string; disabled_at: Date | null }>(
    `insert into users (tenant_key, app_id, open_id, display_name, avatar_url, account_tag, last_login_at)
     values ($1,$2,$3,$4,$5,$6, now())
     on conflict (tenant_key, app_id, open_id)
     do update set display_name = excluded.display_name, avatar_url = excluded.avatar_url, last_login_at = now(), updated_at = now()
     returning id, disabled_at`,
    [profile.tenantKey, profile.appId, profile.openId, profile.name, profile.avatarUrl, profile.openId.slice(-6)]
  );
  return { id: res.rows[0]!.id, disabledAt: res.rows[0]!.disabled_at };
}
