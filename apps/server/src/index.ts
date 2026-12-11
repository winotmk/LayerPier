import { join } from 'node:path';
import { createPool, runMigrations } from '@aiw/db';
import { ConfigError, loadConfig } from './config.js';
import { createContext } from './context.js';
import { createHub } from './realtime/hub.js';
import { buildApp } from './app.js';

const command = process.argv[2];

async function main(): Promise<void> {
  if (command === 'migrate') {
    const cfg = loadConfig();
    const pool = createPool({ url: cfg.databaseUrl, max: 1, applicationName: 'aiw-migrate' });
    try {
      const dir = process.env.AIW_MIGRATIONS_DIR ?? join(process.cwd(), 'packages', 'db', 'migrations');
      const result = await runMigrations(pool, dir);
      console.log(JSON.stringify({ applied: result.applied, version: result.version }));
    } finally {
      await pool.end();
    }
    return;
  }

  let cfg;
  try {
    cfg = loadConfig();
  } catch (e) {
    if (e instanceof ConfigError) {
      console.error('启动失败，缺少或无效的配置项：');
      for (const item of e.missing) console.error(`  - ${item}`);
      process.exit(1);
    }
    throw e;
  }

  const ctx = createContext(cfg);
  ctx.hub = createHub(ctx);

  const app = await buildApp(ctx);
  await app.listen({ port: cfg.port, host: '0.0.0.0' });
  app.log.info(`AI 图像工作台已启动：${cfg.publicOrigin}（版本 ${cfg.appVersion}）`);

  const shutdown = async () => {
    await app.close();
    await ctx.pool.end();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

void main().catch((e) => {
  console.error(e);
  process.exit(1);
});
