import { createPool } from './client.js';
import { runMigrations } from './migrate.js';

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('缺少 DATABASE_URL');
  process.exit(1);
}

const pool = createPool({ url, max: 1, applicationName: 'aiw-migrate' });
try {
  const result = await runMigrations(pool);
  console.log(JSON.stringify({ applied: result.applied, version: result.version }));
} finally {
  await pool.end();
}
