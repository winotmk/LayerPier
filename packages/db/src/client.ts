import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import * as schema from './schema.js';

export type Db = NodePgDatabase<typeof schema>;
export type Pool = pg.Pool;

export interface CreateDbOptions {
  url: string;
  max?: number;
  applicationName?: string;
}

export function createPool(opts: CreateDbOptions): Pool {
  return new pg.Pool({
    connectionString: opts.url,
    max: opts.max ?? 10,
    application_name: opts.applicationName ?? 'aiw',
    // 时间统一以 UTC 存储，界面按用户时区呈现
    options: '-c timezone=UTC'
  });
}

export function createDb(pool: Pool): Db {
  return drizzle(pool, { schema });
}

export { schema };
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
