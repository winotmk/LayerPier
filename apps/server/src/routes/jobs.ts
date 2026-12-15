import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context.js';
import { ok } from '../http.js';
import { assertCsrf, requireAuth } from '../auth/session.js';
import { cancelJob, createJob, getJob, listProjectJobs } from '../services/jobs.js';
import { getCatalog, getDefaultModelId } from '../services/catalog.js';

export function registerJobRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/api/v1/catalog', async (req, reply) => {
    const auth = requireAuth(req);
    const [catalog, defaultModelId] = await Promise.all([getCatalog(ctx), getDefaultModelId(ctx, auth.userId)]);
    return ok(req, reply, { ...catalog, defaultModelId });
  });

  app.post('/api/v1/nodes/:id/jobs', async (req, reply) => {
    const auth = requireAuth(req);
    assertCsrf(req, ctx);
    const { id } = req.params as { id: string };
    const res = await createJob(ctx, auth, id, req.body);
    return reply.code(202).send({ data: res, traceId: req.traceId, headSeq: res.headSeq });
  });

  app.get('/api/v1/projects/:id/jobs', async (req, reply) => {
    const auth = requireAuth(req);
    const { id } = req.params as { id: string };
    const status = (req.query as { status?: string }).status;
    return ok(req, reply, await listProjectJobs(ctx, auth, id, status));
  });

  app.get('/api/v1/jobs/:id', async (req, reply) => {
    const auth = requireAuth(req);
    const { id } = req.params as { id: string };
    return ok(req, reply, await getJob(ctx, auth, id));
  });

  app.post('/api/v1/jobs/:id/cancel', async (req, reply) => {
    const auth = requireAuth(req);
    assertCsrf(req, ctx);
    const { id } = req.params as { id: string };
    return ok(req, reply, await cancelJob(ctx, auth, id));
  });
}
