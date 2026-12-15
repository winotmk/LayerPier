import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { createPool, runMigrations } from '@aiw/db';
import type { Pool } from '@aiw/db';

export interface TestDatabase {
  url: string;
  pool: Pool;
  stop: () => Promise<void>;
  reset: () => Promise<void>;
}

function exec(cmd: string, args: string[]): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { windowsHide: true });
    let out = '';
    child.stdout.on('data', (d) => (out += String(d)));
    child.stderr.on('data', (d) => (out += String(d)));
    child.on('error', () => resolve({ code: 1, out }));
    child.on('close', (code) => resolve({ code: code ?? 1, out }));
  });
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

const TABLES_TO_TRUNCATE = [
  'usage_ledger',
  'quota_daily',
  'job_inputs',
  'jobs',
  'node_leases',
  'version_inputs',
  'versions',
  'edges',
  'nodes',
  'files',
  'project_events',
  'command_receipts',
  'user_project_prefs',
  'project_members',
  'projects',
  'model_test_runs',
  'model_revisions',
  'models',
  'secrets',
  'channel_revisions',
  'channels',
  'sessions',
  'oauth_states',
  'audit_logs',
  'worker_heartbeats',
  'system_state',
  'users'
];

/**
 * 启动测试数据库：优先使用 AIW_TEST_DATABASE_URL（CI），
 * 否则拉起一次性 PostgreSQL 容器。没有 Docker 时返回 null，集成测试会跳过并记录缺口。
 */
export async function startTestDatabase(): Promise<TestDatabase | null> {
  const external = process.env.AIW_TEST_DATABASE_URL;
  if (external) {
    const pool = createPool({ url: external, max: 20, applicationName: 'aiw-test' });
    await runMigrations(pool);
    return { url: external, pool, stop: async () => pool.end(), reset: () => truncate(pool) };
  }

  const port = await freePort();
  const name = `aiw-test-db-${process.pid}-${Date.now()}`;
  const run = await exec('docker', [
    'run',
    '-d',
    '--rm',
    '--name',
    name,
    '-e',
    'POSTGRES_USER=aiw',
    '-e',
    'POSTGRES_PASSWORD=aiw',
    '-e',
    'POSTGRES_DB=aiw_test',
    '--tmpfs',
    '/var/lib/postgresql/data',
    '-p',
    `127.0.0.1:${port}:5432`,
    'postgres:17-alpine'
  ]);
  if (run.code !== 0) {
    console.warn('[testkit] 无法启动 PostgreSQL 容器：', run.out.slice(0, 300));
    return null;
  }

  const url = `postgres://aiw:aiw@127.0.0.1:${port}/aiw_test`;
  let pool: Pool | null = null;
  for (let i = 0; i < 60; i++) {
    try {
      pool = createPool({ url, max: 20, applicationName: 'aiw-test' });
      await pool.query('select 1');
      break;
    } catch {
      pool = null;
      await delay(1000);
    }
  }
  if (!pool) {
    await exec('docker', ['rm', '-f', name]);
    return null;
  }
  await runMigrations(pool);
  return {
    url,
    pool,
    stop: async () => {
      await pool!.end().catch(() => undefined);
      await exec('docker', ['rm', '-f', name]);
    },
    reset: () => truncate(pool!)
  };
}

export async function truncate(pool: Pool): Promise<void> {
  await pool.query(`truncate table ${TABLES_TO_TRUNCATE.join(', ')} restart identity cascade`);
}
