import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');

export interface MigrationResult {
  applied: string[];
  version: string | null;
}

/**
 * 独占迁移锁 + 顺序重放。迁移可从空库重放；已应用的版本不会重复执行。
 */
export async function runMigrations(pool: Pool, dir: string = MIGRATIONS_DIR): Promise<MigrationResult> {
  const client = await pool.connect();
  try {
    await client.query('select pg_advisory_lock(812345678901234567)');
    await client.query(`
      create table if not exists schema_migrations (
        version text primary key,
        applied_at timestamptz not null default now()
      )
    `);
    const appliedRes = await client.query<{ version: string }>('select version from schema_migrations');
    const appliedSet = new Set(appliedRes.rows.map((r) => r.version));
    const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
    const applied: string[] = [];
    for (const file of files) {
      if (appliedSet.has(file)) continue;
      const sql = await readFile(join(dir, file), 'utf8');
      await client.query('begin');
      try {
        await client.query(sql);
        await client.query('insert into schema_migrations (version) values ($1)', [file]);
        await client.query('commit');
        applied.push(file);
      } catch (e) {
        await client.query('rollback');
        throw e;
      }
    }
    const versionRes = await client.query<{ version: string }>(
      'select version from schema_migrations order by applied_at desc, version desc limit 1'
    );
    return { applied, version: versionRes.rows[0]?.version ?? null };
  } finally {
    await client.query('select pg_advisory_unlock(812345678901234567)').catch(() => undefined);
    client.release();
  }
}

export async function currentMigrationVersion(pool: Pool): Promise<string | null> {
  const res = await pool.query<{ version: string }>(
    "select version from schema_migrations order by applied_at desc, version desc limit 1"
  ).catch(() => ({ rows: [] as Array<{ version: string }> }));
  return res.rows[0]?.version ?? null;
}
