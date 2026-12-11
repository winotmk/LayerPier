import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startTestDatabase } from '@aiw/testkit';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const marker = join(root, 'node_modules', '.aiw-test-db.json');

/**
 * 所有需要数据库的测试共用一个临时 PostgreSQL 实例。
 * 没有 Docker 或 AIW_TEST_DATABASE_URL 时，集成测试会跳过并记录缺口。
 */
export default async function setup() {
  const db = await startTestDatabase();
  if (!db) {
    process.env.AIW_TEST_DB = 'missing';
    await mkdir(dirname(marker), { recursive: true });
    await writeFile(marker, JSON.stringify({ url: null }), 'utf8');
    return;
  }
  process.env.AIW_TEST_DB = 'ready';
  process.env.AIW_TEST_DATABASE_URL = db.url;
  await mkdir(dirname(marker), { recursive: true });
  await writeFile(marker, JSON.stringify({ url: db.url }), 'utf8');
  return async () => {
    await db.stop();
  };
}
