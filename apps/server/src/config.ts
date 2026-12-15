import { existsSync, readFileSync } from 'node:fs';
import { z } from 'zod';

export type NodeEnv = 'development' | 'test' | 'production';

export interface AppConfig {
  nodeEnv: NodeEnv;
  isProduction: boolean;
  appVersion: string;
  publicOrigin: string;
  allowedOrigins: string[];
  port: number;
  timezone: string;
  feishu: { appId: string; appSecret: string; tenantKey: string; configured: boolean };
  devMockAuth: boolean;
  localAccounts: Array<{ openId: string; label: string; codeHash: string }>;
  databaseUrl: string;
  sessionSecret: string;
  providerMasterKey: Buffer;
  keyId: string;
  dataRoot: string;
  backupRoot: string;
  providerAllowedHosts: string[];
  workerConcurrency: number;
  maxUploadMib: number;
  logLevel: string;
  /** 允许出站的本机地址，仅开发与测试的 Mock 供应商使用 */
  allowLocalUpstream: boolean;
}

export class ConfigError extends Error {
  constructor(readonly missing: string[]) {
    super(`配置缺失或无效：${missing.join('、')}`);
    this.name = 'ConfigError';
  }
}

const DEV_SESSION_SECRET = 'dev-only-session-secret-not-for-production-use';
const DEV_MASTER_KEY = Buffer.alloc(32, 7).toString('base64');
const EXAMPLE_VALUES = ['change-me', 'changeme', 'example', 'secret', 'password', 'test'];

function readAccounts(path: string): AppConfig['localAccounts'] {
  try {
    const accounts = z.array(z.object({
      openId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
      label: z.string().trim().min(1).max(80),
      codeHash: z.string().regex(/^[a-f0-9]{64}$/)
    }).strict()).min(1).max(30).parse(JSON.parse(readFileSync(path, 'utf8')));
    if (new Set(accounts.map(a => a.openId)).size !== accounts.length) throw new Error();
    return accounts;
  } catch {
    throw new ConfigError(['AIW_DEV_ACCOUNTS_FILE（请检查账号文件和重复 ID）']);
  }
}

function isWeak(value: string): boolean {
  const v = value.toLowerCase();
  return EXAMPLE_VALUES.some((e) => v === e || v.includes(e));
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const nodeEnv = (env.NODE_ENV ?? 'development') as NodeEnv;
  const isProduction = nodeEnv === 'production';
  const missing: string[] = [];

  const appVersion = env.APP_VERSION ?? '0.0.0-dev';
  const publicOrigin = (env.PUBLIC_ORIGIN ?? (isProduction ? '' : 'http://localhost:8080')).replace(/\/+$/, '');
  const allowedOrigins = [...new Set([publicOrigin, ...(env.AIW_ADDITIONAL_ORIGINS ?? '').split(',')
    .map(s => s.trim().replace(/\/+$/, '')).filter(Boolean)])];
  for (const origin of allowedOrigins) {
    try {
      const url = new URL(origin);
      if (url.origin !== origin || !['http:', 'https:'].includes(url.protocol) ||
          (isProduction && url.protocol !== 'https:')) throw new Error();
    } catch {
      missing.push('PUBLIC_ORIGIN / AIW_ADDITIONAL_ORIGINS（请填写完整的站点来源，不含路径）');
    }
  }
  if (!publicOrigin) missing.push('PUBLIC_ORIGIN');
  if (isProduction && publicOrigin && !publicOrigin.startsWith('https://')) missing.push('PUBLIC_ORIGIN（生产必须为 HTTPS）');

  const databaseUrl = env.DATABASE_URL ?? (isProduction ? '' : 'postgres://aiw:aiw@127.0.0.1:5432/aiw');
  if (!databaseUrl) missing.push('DATABASE_URL');

  const sessionSecret = env.SESSION_SECRET ?? (isProduction ? '' : DEV_SESSION_SECRET);
  if (!sessionSecret) missing.push('SESSION_SECRET');
  else if (isProduction && (sessionSecret.length < 32 || isWeak(sessionSecret))) missing.push('SESSION_SECRET（至少 32 位且不得使用示例值）');

  const masterKeyRaw = env.PROVIDER_MASTER_KEY_FILE
    ? readFileSync(env.PROVIDER_MASTER_KEY_FILE, 'utf8').trim()
    : env.PROVIDER_MASTER_KEY ?? (isProduction ? '' : DEV_MASTER_KEY);
  let providerMasterKey: Buffer = Buffer.alloc(0);
  if (!masterKeyRaw) missing.push('PROVIDER_MASTER_KEY');
  else {
    const decoded = Buffer.from(masterKeyRaw, 'base64');
    if (decoded.length !== 32) missing.push('PROVIDER_MASTER_KEY（base64 解码后必须为 32 字节）');
    else if (isProduction && isWeak(masterKeyRaw)) missing.push('PROVIDER_MASTER_KEY（不得使用示例值）');
    else providerMasterKey = decoded;
  }

  // 生产模式发现模拟身份开关开启直接拒绝启动
  const devMockAuth = (env.AIW_DEV_MOCK_AUTH ?? 'false').toLowerCase() === 'true';
  if (isProduction && devMockAuth) missing.push('AIW_DEV_MOCK_AUTH（生产模式禁止开启模拟身份）');
  const localAccounts = devMockAuth && env.AIW_DEV_ACCOUNTS_FILE ? readAccounts(env.AIW_DEV_ACCOUNTS_FILE) : [];
  if (devMockAuth && !localAccounts.length && nodeEnv !== 'test' &&
      allowedOrigins.some(origin => !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin))) {
    missing.push('AIW_DEV_ACCOUNTS_FILE（局域网模拟登录需要固定账号及登录码）');
  }

  const feishu = {
    appId: env.FEISHU_APP_ID ?? '',
    appSecret: env.FEISHU_APP_SECRET ?? '',
    tenantKey: env.FEISHU_TENANT_KEY ?? '',
    configured: false
  };
  feishu.configured = Boolean(feishu.appId && feishu.appSecret && feishu.tenantKey);

  if (missing.length) throw new ConfigError(missing);

  return {
    nodeEnv,
    isProduction,
    appVersion,
    publicOrigin,
    allowedOrigins,
    port: Number(env.APP_PORT ?? 8080),
    timezone: env.APP_TIMEZONE ?? 'Asia/Shanghai',
    feishu,
    devMockAuth,
    localAccounts,
    databaseUrl,
    sessionSecret,
    providerMasterKey,
    keyId: env.KEY_ID ?? 'primary',
    dataRoot: env.DATA_ROOT ?? './data',
    backupRoot: env.BACKUP_ROOT ?? './backups',
    providerAllowedHosts: (env.PROVIDER_ALLOWED_HOSTS ?? 'api.openai.com,generativelanguage.googleapis.com,api.minimax.cn,aihubmix.com')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    workerConcurrency: Number(env.WORKER_CONCURRENCY ?? 4),
    maxUploadMib: Number(env.MAX_UPLOAD_MIB ?? 20),
    logLevel: env.LOG_LEVEL ?? 'info',
    allowLocalUpstream: !isProduction
  };
}

/** 登录页展示的部署检查项。 */
export function authMissingItems(cfg: Pick<AppConfig, 'feishu'>): string[] {
  const missing: string[] = [];
  if (!cfg.feishu.appId) missing.push('FEISHU_APP_ID');
  if (!cfg.feishu.appSecret) missing.push('FEISHU_APP_SECRET');
  if (!cfg.feishu.tenantKey) missing.push('FEISHU_TENANT_KEY');
  return missing;
}

export function dataRootExists(cfg: AppConfig): boolean {
  return existsSync(cfg.dataRoot);
}
