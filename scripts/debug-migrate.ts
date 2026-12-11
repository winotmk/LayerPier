/**
 * 开发辅助：打印当前数据库的迁移版本与表清单，用于确认迁移可从空库重放。
 * 用法：pnpm exec tsx scripts/debug-migrate.ts
 */
import { startTestDatabase } from '../packages/testkit/src/db.js';
import { createPool } from '../packages/db/src/client.js';

const db = await startTestDatabase();
if (!db) {
  console.error('没有可用的测试数据库（需要 Docker 或 AIW_TEST_DATABASE_URL）');
  process.exit(1);
}
const pool = createPool({ url: db.url, max: 2 });
try {
  const migrations = await pool.query('select version, applied_at from schema_migrations order by version');
  console.log('迁移记录：', migrations.rows);
  const tables = await pool.query("select table_name from information_schema.tables where table_schema = 'public' order by 1");
  console.log('表清单：', tables.rows.map((r: any) => r.table_name).join(', '));
} finally {
  await pool.end();
  await db.stop();
}
