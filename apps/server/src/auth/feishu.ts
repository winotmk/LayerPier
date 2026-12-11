import { digest, randomToken, safeEqual } from '../crypto.js';
import type { AppContext } from '../context.js';
import { err } from '@aiw/domain';

const AUTHORIZE_URL = 'https://open.feishu.cn/open-apis/authen/v1/authorize';
const TOKEN_URL = 'https://open.feishu.cn/open-apis/authen/v3/app_access_token';
const USER_TOKEN_URL = 'https://open.feishu.cn/open-apis/authen/v1/oidc/access_token';
const USER_INFO_URL = 'https://open.feishu.cn/open-apis/authen/v1/user_info';

export interface FeishuProfile {
  openId: string;
  unionId: string | null;
  name: string;
  avatarUrl: string | null;
  tenantKey: string;
}

interface StateRecord {
  id: string;
  binding: string;
  return_path: string;
  code_verifier: string | null;
  expires_at: Date;
  used_at: Date | null;
}

function bindingFor(req: { headers: Record<string, unknown>; ip: string }): string {
  const ua = String(req.headers['user-agent'] ?? '');
  return digest(`${req.ip}|${ua}`);
}

/** 生成高熵一次性 state，服务端存摘要并绑定浏览器，5 分钟有效。 */
export async function createAuthState(
  ctx: AppContext,
  req: { headers: Record<string, unknown>; ip: string },
  returnPath: string
): Promise<{ state: string; codeChallenge: string }> {
  const state = randomToken(32);
  const verifier = randomToken(48);
  const challenge = digest(verifier);
  const safePath = returnPath.startsWith('/') && !returnPath.startsWith('//') ? returnPath : '/projects';
  await ctx.pool.query(
    `insert into oauth_states (state_digest, binding, return_path, code_verifier, expires_at)
     values ($1,$2,$3,$4, now() + interval '5 minutes')`,
    [digest(state), bindingFor(req), safePath, verifier]
  );
  return { state, codeChallenge: challenge };
}

/** 原子消费 state：校验浏览器绑定、时效与是否已使用。 */
export async function consumeAuthState(ctx: AppContext, state: string, req: { headers: Record<string, unknown>; ip: string }): Promise<StateRecord> {
  const res = await ctx.pool.query<StateRecord>(
    `update oauth_states set used_at = now()
      where state_digest = $1 and used_at is null and expires_at > now()
      returning id, binding, return_path, code_verifier, expires_at, used_at`,
    [digest(state)]
  );
  const row = res.rows[0];
  if (!row) throw err.badRequest('授权状态无效、已使用或已过期，请重新发起登录');
  if (!safeEqual(row.binding, bindingFor(req))) throw err.forbidden('授权请求与当前浏览器不匹配，请重新登录');
  return row;
}

export function authorizeUrl(cfg: { publicOrigin: string; feishu: { appId: string } }, state: string, codeChallenge: string): string {
  const redirect = `${cfg.publicOrigin}/api/v1/auth/feishu/callback`;
  const url = new URL(AUTHORIZE_URL);
  url.searchParams.set('app_id', cfg.feishu.appId);
  url.searchParams.set('redirect_uri', redirect);
  url.searchParams.set('scope', 'contact:user.base:readonly');
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

/** 用授权码换取用户信息并校验 tenant_key。 */
export async function exchangeCodeForProfile(
  ctx: AppContext,
  code: string,
  codeVerifier: string | null
): Promise<FeishuProfile> {
  const { appId, appSecret, tenantKey } = ctx.cfg.feishu;

  // 1) 应用凭证
  const appRes = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ app_id: appId, app_secret: appSecret })
  });
  if (!appRes.ok) throw err.unavailable('无法向飞书获取应用凭证');
  const appJson = (await appRes.json()) as { app_access_token?: string; code?: number; msg?: string };
  if (!appJson.app_access_token) throw err.unavailable(`飞书应用凭证不可用：${appJson.msg ?? '未知错误'}`);

  // 2) 授权码换取 user_access_token（支持 PKCE 时附带 code_verifier）
  const body: Record<string, string> = { grant_type: 'authorization_code', code };
  if (codeVerifier) body.code_verifier = codeVerifier;
  const tokenRes = await fetch(USER_TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${appJson.app_access_token}` },
    body: JSON.stringify(body)
  });
  if (!tokenRes.ok) throw err.unauthorized('授权码无效或已过期，请重新登录');
  const tokenJson = (await tokenRes.json()) as { code?: number; msg?: string; data?: { access_token?: string } };
  const userToken = tokenJson.data?.access_token;
  if (!userToken) throw err.unauthorized(`无法换取用户令牌：${tokenJson.msg ?? '未知错误'}`);

  // 3) 用户信息（仅登录时使用，不长期保存飞书令牌）
  const userRes = await fetch(USER_INFO_URL, {
    method: 'GET',
    headers: { authorization: `Bearer ${userToken}` }
  });
  if (!userRes.ok) throw err.unavailable('无法向飞书获取用户信息');
  const userJson = (await userRes.json()) as {
    code?: number;
    msg?: string;
    data?: { open_id?: string; union_id?: string; name?: string; avatar_url?: string; tenant_key?: string };
  };
  const data = userJson.data;
  if (!data?.open_id) throw err.unauthorized(`飞书未返回用户身份：${userJson.msg ?? '未知错误'}`);

  // 校验租户：只允许本企业成员
  if (data.tenant_key && data.tenant_key !== tenantKey) {
    throw err.forbidden('该账号不属于本企业，请使用本企业飞书账号登录');
  }

  return {
    openId: data.open_id,
    unionId: data.union_id ?? null,
    name: data.name ?? '未命名用户',
    avatarUrl: data.avatar_url ?? null,
    tenantKey
  };
}

/** 以 tenant_key + app_id + open_id 为唯一身份写入或更新用户。 */
export async function upsertUser(ctx: AppContext, profile: FeishuProfile): Promise<{ id: string; disabledAt: Date | null }> {
  const accountTag = profile.openId.slice(-6);
  const res = await ctx.pool.query<{ id: string; disabled_at: Date | null }>(
    `insert into users (tenant_key, app_id, open_id, display_name, avatar_url, account_tag, last_login_at)
     values ($1,$2,$3,$4,$5,$6, now())
     on conflict (tenant_key, app_id, open_id)
     do update set display_name = excluded.display_name, avatar_url = excluded.avatar_url, last_login_at = now(), updated_at = now()
     returning id, disabled_at`,
    [profile.tenantKey, ctx.cfg.feishu.appId || 'app', profile.openId, profile.name, profile.avatarUrl, accountTag]
  );
  return { id: res.rows[0]!.id, disabledAt: res.rows[0]!.disabled_at };
}
