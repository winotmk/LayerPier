import type { FastifyInstance } from 'fastify';
import { currentMigrationVersion } from '@aiw/db';
import type { AppContext } from '../context.js';
import { ok } from '../http.js';

export function registerHealthRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/health/live', async (req, reply) => {
    return reply.send({ data: { ok: true, version: ctx.cfg.appVersion }, traceId: req.traceId });
  });

  app.get('/health/ready', async (req, reply) => {
    const checks: Record<string, { ok: boolean; detail?: string }> = {};
    try {
      await ctx.pool.query('select 1');
      checks.database = { ok: true };
    } catch (e) {
      checks.database = { ok: false, detail: (e as Error).message };
    }

    try {
      const version = await currentMigrationVersion(ctx.pool);
      checks.migrations = version ? { ok: true, detail: version } : { ok: false, detail: '尚未执行迁移' };
    } catch (e) {
      checks.migrations = { ok: false, detail: (e as Error).message };
    }

    try {
      const probe = `.ready-probe-${Date.now()}`;
      await ctx.storage.write(probe, Buffer.from('ok'));
      await ctx.storage.remove(probe);
      const space = await ctx.storage.freeSpace();
      checks.storage = { ok: true, detail: space ? `free=${space.free}` : 'unknown' };
    } catch (e) {
      checks.storage = { ok: false, detail: (e as Error).message };
    }

    const okAll = Object.values(checks).every((c) => c.ok);
    return reply.code(okAll ? 200 : 503).send({ data: { ok: okAll, checks }, traceId: req.traceId });
  });

  app.get('/api/v1/health/ready', async (req, reply) => {
    const res = await app.inject({ method: 'GET', url: '/health/ready' });
    return reply.code(res.statusCode).send(res.json());
  });

  void ok;
}
