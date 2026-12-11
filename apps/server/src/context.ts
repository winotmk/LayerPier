import { createDb, createPool, type Db, type Pool } from '@aiw/db';
import { LocalStorage, type Storage } from '@aiw/storage';
import { createAdapterRegistry, type ImageAdapter } from '@aiw/providers';
import type { Protocol } from '@aiw/contracts';
import type { AppConfig } from './config.js';
import type { RealtimeHub } from './realtime/hub.js';

export interface AppContext {
  cfg: AppConfig;
  pool: Pool;
  db: Db;
  storage: Storage;
  adapters: Map<Protocol, ImageAdapter>;
  /** 事件广播入口；测试中可替换为记录器。 */
  hub: RealtimeHub;
  now: () => Date;
}

/** 占位实时中心：上下文创建后由入口或测试注入真实实现。 */
const NOOP_HUB: RealtimeHub = {
  attach() {},
  broadcastRaw() {},
  broadcastLease() {},
  broadcastPresence() {},
  revokeProject() {},
  revokeProjectForUser() {},
  kickSession() {},
  catalogChanged() {},
  stop() {}
};

export function createContext(cfg: AppConfig, hub: RealtimeHub = NOOP_HUB): AppContext {
  const pool = createPool({ url: cfg.databaseUrl, max: 20, applicationName: 'aiw-api' });
  const db = createDb(pool);
  const storage = new LocalStorage(cfg.dataRoot);
  const adapters = createAdapterRegistry({
    policy: { allowedHosts: cfg.providerAllowedHosts, allowInsecureLocalhost: cfg.allowLocalUpstream }
  });
  return { cfg, pool, db, storage, adapters, hub, now: () => new Date() };
}
