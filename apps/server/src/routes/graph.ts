import type { FastifyInstance } from 'fastify';
import { AcquireLeasesSchema } from '@aiw/contracts';
import type { AppContext } from '../context.js';
import { ok, parse } from '../http.js';
import { assertCsrf, requireAuth } from '../auth/session.js';
import { getProjectAccess, requireEditor } from '../services/access.js';
import { getReceipt, listEvents, submitCommand } from '../services/commands.js';
import { acquireLeases, listLeases, releaseLease, renewLease } from '../services/leases.js';
import { getSnapshot } from '../services/snapshot.js';

export function registerGraphRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/api/v1/projects/:id/snapshot', async (req, reply) => {
    const auth = requireAuth(req);
    const { id } = req.params as { id: string };
    const snapshot = await getSnapshot(ctx, auth, id);
    return ok(req, reply, snapshot, { headSeq: snapshot.headSeq });
  });

  app.get('/api/v1/projects/:id/events', async (req, reply) => {
    const auth = requireAuth(req);
    const { id } = req.params as { id: string };
    const after = Number((req.query as { after?: string }).after ?? 0);
    const limit = Math.min(500, Number((req.query as { limit?: string }).limit ?? 200));
    const res = await listEvents(ctx, auth, id, Number.isFinite(after) ? after : 0, limit);
    if (res.resetRequired) {
      return reply.code(409).send({
        code: 'CONFLICT',
        message: '事件已超出保留窗口，请重新加载快照',
        traceId: req.traceId,
        details: { resetRequired: true, headSeq: res.headSeq }
      });
    }
    return ok(req, reply, res, { headSeq: res.headSeq });
  });

  app.get('/api/v1/projects/:id/receipts/:opId', async (req, reply) => {
    const auth = requireAuth(req);
    const { id, opId } = req.params as { id: string; opId: string };
    await getProjectAccess(ctx, auth.userId, id);
    const receipt = await getReceipt(ctx, auth, id, opId);
    return ok(req, reply, { receipt });
  });

  app.post('/api/v1/projects/:id/commands', async (req, reply) => {
    const auth = requireAuth(req);
    assertCsrf(req, ctx);
    const { id } = req.params as { id: string };
    const result = await submitCommand(ctx, auth, id, req.body);
    return ok(req, reply, result, { headSeq: result.headSeq });
  });

  app.post('/api/v1/projects/:id/leases', async (req, reply) => {
    const auth = requireAuth(req);
    assertCsrf(req, ctx);
    const { id } = req.params as { id: string };
    await requireEditor(ctx, auth.userId, id);
    const body = parse(AcquireLeasesSchema, req.body);
    const res = await acquireLeases(ctx, auth.userId, id, body.nodeIds, body.tabId);
    return ok(req, reply, res);
  });

  app.patch('/api/v1/projects/:id/leases/:leaseId', async (req, reply) => {
    const auth = requireAuth(req);
    assertCsrf(req, ctx);
    const { leaseId } = req.params as { leaseId: string };
    return ok(req, reply, await renewLease(ctx, auth.userId, leaseId));
  });

  app.delete('/api/v1/projects/:id/leases/:leaseId', async (req, reply) => {
    const auth = requireAuth(req);
    assertCsrf(req, ctx);
    const { leaseId } = req.params as { leaseId: string };
    await releaseLease(ctx, auth.userId, leaseId);
    return ok(req, reply, { released: true });
  });

  app.get('/api/v1/projects/:id/leases', async (req, reply) => {
    const auth = requireAuth(req);
    const { id } = req.params as { id: string };
    await getProjectAccess(ctx, auth.userId, id);
    return ok(req, reply, await listLeases(ctx, id));
  });
}
