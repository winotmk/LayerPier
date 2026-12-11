import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AppContext } from '../context.js';
import { ok } from '../http.js';
import { assertCsrf, requireAuth } from '../auth/session.js';
import {
  assertAdmin,
  checkChannel,
  createChannel,
  createModel,
  healthSummary,
  listAdminJobs,
  listAudit,
  listChannels,
  listModels,
  listUsers,
  listChannelModels,
  patchChannel,
  patchModel,
  patchUser,
  publishModel,
  resolveJob,
  setChannelSecret,
  testModel,
  usageSummary
} from '../services/admin.js';

export function registerAdminRoutes(app: FastifyInstance, ctx: AppContext): void {
  const guard = async (req: FastifyRequest) => {
    const auth = requireAuth(req);
    assertAdmin(auth);
    return auth;
  };

  app.get('/api/v1/admin/channels', async (req, reply) => {
    await guard(req);
    return ok(req, reply, await listChannels(ctx));
  });

  app.post('/api/v1/admin/channels', async (req, reply) => {
    const auth = await guard(req);
    assertCsrf(req, ctx);
    const channel = await createChannel(ctx, auth, req.body);
    return reply.code(201).send({ data: channel, traceId: req.traceId });
  });

  app.patch('/api/v1/admin/channels/:id', async (req, reply) => {
    const auth = await guard(req);
    assertCsrf(req, ctx);
    const { id } = req.params as { id: string };
    return ok(req, reply, await patchChannel(ctx, auth, id, req.body));
  });

  app.post('/api/v1/admin/channels/:id/secret', async (req, reply) => {
    const auth = await guard(req);
    assertCsrf(req, ctx);
    const { id } = req.params as { id: string };
    await setChannelSecret(ctx, auth, id, req.body);
    return ok(req, reply, { ok: true });
  });

  app.post('/api/v1/admin/channels/:id/check', async (req, reply) => {
    const auth = await guard(req);
    assertCsrf(req, ctx);
    const { id } = req.params as { id: string };
    return ok(req, reply, await checkChannel(ctx, auth, id));
  });

  app.get('/api/v1/admin/channels/:id/models', async (req, reply) => {
    const auth = await guard(req);
    const { id } = req.params as { id: string };
    return ok(req, reply, await listChannelModels(ctx, auth, id));
  });

  app.get('/api/v1/admin/models', async (req, reply) => {
    await guard(req);
    return ok(req, reply, await listModels(ctx));
  });

  app.post('/api/v1/admin/models', async (req, reply) => {
    const auth = await guard(req);
    assertCsrf(req, ctx);
    const model = await createModel(ctx, auth, req.body);
    return reply.code(201).send({ data: model, traceId: req.traceId });
  });

  app.patch('/api/v1/admin/models/:id', async (req, reply) => {
    const auth = await guard(req);
    assertCsrf(req, ctx);
    const { id } = req.params as { id: string };
    await patchModel(ctx, auth, id, req.body);
    return ok(req, reply, { ok: true });
  });

  app.post('/api/v1/admin/models/:id/test', async (req, reply) => {
    const auth = await guard(req);
    assertCsrf(req, ctx);
    const { id } = req.params as { id: string };
    return ok(req, reply, await testModel(ctx, auth, id, req.body));
  });

  app.post('/api/v1/admin/models/:id/publish', async (req, reply) => {
    const auth = await guard(req);
    assertCsrf(req, ctx);
    const { id } = req.params as { id: string };
    return ok(req, reply, await publishModel(ctx, auth, id));
  });

  app.get('/api/v1/admin/users', async (req, reply) => {
    await guard(req);
    return ok(req, reply, await listUsers(ctx));
  });

  app.patch('/api/v1/admin/users/:id', async (req, reply) => {
    const auth = await guard(req);
    assertCsrf(req, ctx);
    const { id } = req.params as { id: string };
    await patchUser(ctx, auth, id, req.body);
    return ok(req, reply, { ok: true });
  });

  app.get('/api/v1/admin/jobs', async (req, reply) => {
    await guard(req);
    const q = req.query as { status?: string; userId?: string; projectId?: string; limit?: string };
    return ok(req, reply, await listAdminJobs(ctx, { status: q.status, userId: q.userId, projectId: q.projectId, limit: Math.min(200, Number(q.limit ?? 50)) }));
  });

  app.post('/api/v1/admin/jobs/:id/resolve', async (req, reply) => {
    const auth = await guard(req);
    assertCsrf(req, ctx);
    const { id } = req.params as { id: string };
    return ok(req, reply, await resolveJob(ctx, auth, id, req.body));
  });

  app.get('/api/v1/admin/usage', async (req, reply) => {
    await guard(req);
    const q = req.query as { from?: string; to?: string; channelId?: string; userId?: string };
    return ok(req, reply, await usageSummary(ctx, q));
  });

  app.get('/api/v1/admin/audit', async (req, reply) => {
    await guard(req);
    const limit = Math.min(200, Number((req.query as { limit?: string }).limit ?? 50));
    return ok(req, reply, await listAudit(ctx, limit));
  });

  app.get('/api/v1/admin/health', async (req, reply) => {
    await guard(req);
    return ok(req, reply, await healthSummary(ctx));
  });
}
