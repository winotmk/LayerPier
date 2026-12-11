import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { loadConfig, type AppConfig } from '../../apps/server/src/config.js';
import { createContext, type AppContext } from '../../apps/server/src/context.js';
import { createHub, createRecordingHub } from '../../apps/server/src/realtime/hub.js';
import { buildApp } from '../../apps/server/src/app.js';
import { truncate } from '@aiw/testkit';

export interface TestApp {
  app: FastifyInstance;
  ctx: AppContext;
  cfg: AppConfig;
  hub: ReturnType<typeof createRecordingHub> | ReturnType<typeof createHub>;
  close: () => Promise<void>;
}

export async function readDbUrl(): Promise<string | null> {
  if (process.env.AIW_TEST_DATABASE_URL) return process.env.AIW_TEST_DATABASE_URL;
  try {
    const raw = await readFile(join(process.cwd(), 'node_modules', '.aiw-test-db.json'), 'utf8');
    const parsed = JSON.parse(raw) as { url: string | null };
    return parsed.url;
  } catch {
    return null;
  }
}

export async function createTestApp(opts: { resetDb?: boolean; realHub?: boolean } = {}): Promise<TestApp> {
  const url = await readDbUrl();
  if (!url) throw new Error('NO_TEST_DB');
  const dataRoot = await mkdtemp(join(tmpdir(), 'aiw-data-'));
  const cfg = loadConfig({
    NODE_ENV: 'test',
    AIW_DEV_MOCK_AUTH: 'true',
    DATABASE_URL: url,
    DATA_ROOT: dataRoot,
    PUBLIC_ORIGIN: 'http://localhost:8080',
    APP_TIMEZONE: 'Asia/Shanghai',
    PROVIDER_ALLOWED_HOSTS: '127.0.0.1,localhost'
  });
  const ctx = createContext(cfg);
  const hub = createRecordingHub();
  ctx.hub = opts.realHub ? createHub(ctx) : hub;
  if (opts.resetDb !== false) await truncate(ctx.pool);
  const app = await buildApp(ctx);
  return {
    app,
    ctx,
    cfg,
    hub,
    close: async () => {
      await app.close();
      await ctx.pool.end();
      await rm(dataRoot, { recursive: true, force: true });
    }
  };
}

export interface TestSession {
  userId: string;
  cookie: string;
  csrfToken: string;
  openId: string;
}

export async function login(app: FastifyInstance, openId: string, displayName?: string): Promise<TestSession> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/dev/login',
    payload: { openId, displayName }
  });
  if (res.statusCode !== 200) throw new Error(`登录失败：${res.statusCode} ${res.body}`);
  const setCookie = res.headers['set-cookie'];
  const cookieHeader = Array.isArray(setCookie) ? setCookie[0]! : String(setCookie);
  const cookie = cookieHeader.split(';')[0]!;
  const body = res.json() as { data: { userId: string; csrfToken: string } };
  return { userId: body.data.userId, cookie, csrfToken: body.data.csrfToken, openId };
}

export function authHeaders(s: TestSession, extra: Record<string, string> = {}): Record<string, string> {
  return { cookie: s.cookie, 'x-csrf-token': s.csrfToken, ...extra };
}

/** 构造 multipart 请求体，用于文件上传测试。 */
export function multipartBody(field: string, filename: string, contentType: string, data: Buffer): { body: Buffer; headers: Record<string, string> } {
  const boundary = `----aiwtest${Date.now()}`;
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`,
    'utf8'
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  return {
    body: Buffer.concat([head, data, tail]),
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` }
  };
}

import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';

export interface TestWorker {
  proc: ChildProcess;
  stop: () => Promise<void>;
}

/** 以子进程启动真实 Worker，指向测试数据库与数据卷。 */
export async function startWorker(t: TestApp, extraEnv: Record<string, string> = {}): Promise<TestWorker> {
  const workerPath = join(process.cwd(), 'apps', 'worker', 'src', 'index.ts');
  const proc = spawn(process.execPath, ['--import', 'tsx', workerPath], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NODE_ENV: 'test',
      DATABASE_URL: t.cfg.databaseUrl,
      DATA_ROOT: t.cfg.dataRoot,
      LOG_LEVEL: 'silent',
      PROVIDER_ALLOWED_HOSTS: '127.0.0.1,localhost',
      AIW_DEV_MOCK_AUTH: 'true',
      WORKER_CONCURRENCY: '4',
      ...extraEnv
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let stderr = '';
  proc.stderr?.on('data', (d) => (stderr += String(d)));
  await new Promise((r) => setTimeout(r, 1500));
  if (proc.exitCode !== null) throw new Error(`Worker 启动失败：${stderr}`);
  return {
    proc,
    stop: async () => {
      if (proc.exitCode === null) {
        proc.kill('SIGTERM');
        await new Promise((r) => setTimeout(r, 300));
        if (proc.exitCode === null) proc.kill('SIGKILL');
      }
    }
  };
}

/** 写入一个指向模拟上游的渠道与已发布模型。 */
export async function seedMockModel(pool: import('pg').Pool, baseUrl: string, alias = '模拟模型'): Promise<{ channelId: string; modelId: string }> {
  const ch = await pool.query<{ id: string }>(
    'insert into channels (name, enabled, current_revision) values ($1, true, 1) returning id',
    [`渠道-${randomUUID().slice(0, 6)}`]
  );
  const channelId = ch.rows[0]!.id;
  await pool.query(
    `insert into channel_revisions (channel_id, revision, protocol, base_url, limits)
     values ($1, 1, 'mock', $2, $3)`,
    [channelId, baseUrl, JSON.stringify({ timeoutMs: 20000, concurrency: 4, requestsPerMinute: 120 })]
  );
  const m = await pool.query<{ id: string }>(
    'insert into models (channel_id, alias, enabled, published, sort) values ($1,$2,true,true,10) returning id',
    [channelId, alias]
  );
  const modelId = m.rows[0]!.id;
  const caps = {
    textToImage: true,
    imageToImage: true,
    maxReferenceImages: 4,
    allowedFormats: ['png', 'jpeg', 'webp'],
    sizes: [
      { id: '1024x1024', label: '1:1', width: 1024, height: 1024, ratio: '1:1' },
      { id: '512x512', label: '1:1 小图', width: 512, height: 512, ratio: '1:1' }
    ],
    quality: [{ id: 'standard', label: '标准' }],
    maxOutputs: 4,
    supportsSeed: true,
    supportsNegativePrompt: true,
    supportsTransparentBackground: true,
    requiresExactSize: false,
    fitPolicy: 'scale'
  };
  const rev = await pool.query<{ id: string }>(
    `insert into model_revisions (model_id, revision, external_id, capabilities, defaults, price, adapter_version)
     values ($1, 1, 'mock-image-1', $2, $3, $4, '1.0.0') returning id`,
    [modelId, JSON.stringify(caps), JSON.stringify({ size: '512x512', count: 1 }), JSON.stringify({ amount: '0.04', currency: 'USD', unit: 'image' })]
  );
  await pool.query('update models set current_revision = $2 where id = $1', [modelId, rev.rows[0]!.id]);
  return { channelId, modelId };
}

export async function waitFor<T>(fn: () => Promise<T | null | false | undefined>, timeoutMs = 20000, intervalMs = 200): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() - start > timeoutMs) throw new Error('等待超时');
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}
