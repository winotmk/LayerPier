import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context.js';
import { ok } from '../http.js';
import { requireAuth } from '../auth/session.js';
import { getVersion, listVersions } from '../services/versions.js';
import { getProjectStatuses } from '../services/status.js';
import { getProjectAccess } from '../services/access.js';

export function registerVersionRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/api/v1/nodes/:id/versions', async (req, reply) => {
    const auth = requireAuth(req);
    const { id } = req.params as { id: string };
    const q = req.query as { limit?: string; cursor?: string };
    const limit = Math.min(100, Math.max(1, Number(q.limit ?? 30)));
    const { items, nextCursor } = await listVersions(ctx, auth, id, { limit, cursor: q.cursor });
    return ok(req, reply, items, { nextCursor });
  });

  app.get('/api/v1/versions/:id', async (req, reply) => {
    const auth = requireAuth(req);
    const { id } = req.params as { id: string };
    return ok(req, reply, await getVersion(ctx, auth, id));
  });

  app.get('/api/v1/projects/:id/statuses', async (req, reply) => {
    const auth = requireAuth(req);
    const { id } = req.params as { id: string };
    await getProjectAccess(ctx, auth.userId, id);
    return ok(req, reply, await getProjectStatuses(ctx, id));
  });
}
