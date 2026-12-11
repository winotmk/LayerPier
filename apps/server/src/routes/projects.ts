import type { FastifyInstance } from 'fastify';
import { CreateProjectSchema, PatchProjectSchema, ProjectListFilterSchema, PutMemberSchema, TransferProjectSchema } from '@aiw/contracts';
import type { AppContext } from '../context.js';
import { ok, parse } from '../http.js';
import { assertCsrf, requireAuth } from '../auth/session.js';
import {
  createProject,
  listMembers,
  listProjects,
  patchProject,
  putMember,
  removeMember,
  restoreProject,
  searchDirectory,
  softDeleteProject,
  touchProjectOpened,
  transferProject
} from '../services/projects.js';
import { getProjectAccess } from '../services/access.js';

export function registerProjectRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/api/v1/projects', async (req, reply) => {
    const auth = requireAuth(req);
    const filter = parse(ProjectListFilterSchema, req.query);
    const { items, nextCursor } = await listProjects(ctx, auth.userId, filter);
    return ok(req, reply, items, { nextCursor });
  });

  app.post('/api/v1/projects', async (req, reply) => {
    const auth = requireAuth(req);
    assertCsrf(req, ctx);
    const body = parse(CreateProjectSchema, req.body);
    const project = await createProject(ctx, auth.userId, body.title);
    return reply.code(201).send({ data: project, traceId: req.traceId });
  });

  app.patch('/api/v1/projects/:id', async (req, reply) => {
    const auth = requireAuth(req);
    assertCsrf(req, ctx);
    const { id } = req.params as { id: string };
    const body = parse(PatchProjectSchema, req.body);
    const res = await patchProject(ctx, auth.userId, id, body);
    return ok(req, reply, { id, headSeq: res.headSeq }, { headSeq: res.headSeq });
  });

  app.delete('/api/v1/projects/:id', async (req, reply) => {
    const auth = requireAuth(req);
    assertCsrf(req, ctx);
    const { id } = req.params as { id: string };
    await softDeleteProject(ctx, auth.userId, id);
    return ok(req, reply, { id, deleted: true });
  });

  app.post('/api/v1/projects/:id/restore', async (req, reply) => {
    const auth = requireAuth(req);
    assertCsrf(req, ctx);
    const { id } = req.params as { id: string };
    await restoreProject(ctx, auth.userId, id);
    return ok(req, reply, { id, restored: true });
  });

  app.post('/api/v1/projects/:id/transfer', async (req, reply) => {
    const auth = requireAuth(req);
    assertCsrf(req, ctx);
    const { id } = req.params as { id: string };
    const body = parse(TransferProjectSchema, req.body);
    await transferProject(ctx, auth.userId, id, body.newOwnerId);
    return ok(req, reply, { id, ownerId: body.newOwnerId });
  });

  app.get('/api/v1/projects/:id/members', async (req, reply) => {
    const auth = requireAuth(req);
    const { id } = req.params as { id: string };
    return ok(req, reply, await listMembers(ctx, auth.userId, id));
  });

  app.get('/api/v1/projects/:id/members/:userId', async (req, reply) => {
    const auth = requireAuth(req);
    const { id, userId } = req.params as { id: string; userId: string };
    const members = await listMembers(ctx, auth.userId, id);
    const member = members.find((m) => m.userId === userId);
    if (!member) return reply.code(404).send({ code: 'NOT_FOUND', message: '该成员不存在', traceId: req.traceId });
    return ok(req, reply, member);
  });

  app.put('/api/v1/projects/:id/members/:userId', async (req, reply) => {
    const auth = requireAuth(req);
    assertCsrf(req, ctx);
    const { id, userId } = req.params as { id: string; userId: string };
    const body = parse(PutMemberSchema, req.body);
    await putMember(ctx, auth.userId, id, userId, body.role);
    return ok(req, reply, { projectId: id, userId, role: body.role });
  });

  app.delete('/api/v1/projects/:id/members/:userId', async (req, reply) => {
    const auth = requireAuth(req);
    assertCsrf(req, ctx);
    const { id, userId } = req.params as { id: string; userId: string };
    await removeMember(ctx, auth.userId, id, userId);
    return ok(req, reply, { projectId: id, userId, removed: true });
  });

  app.get('/api/v1/directory', async (req, reply) => {
    const auth = requireAuth(req);
    const q = typeof (req.query as { q?: string }).q === 'string' ? (req.query as { q: string }).q : '';
    return ok(req, reply, await searchDirectory(ctx, auth.userId, q));
  });

  app.post('/api/v1/projects/:id/opened', async (req, reply) => {
    const auth = requireAuth(req);
    assertCsrf(req, ctx);
    const { id } = req.params as { id: string };
    await getProjectAccess(ctx, auth.userId, id);
    await touchProjectOpened(ctx, auth.userId, id);
    return ok(req, reply, { ok: true });
  });

  app.get('/api/v1/projects/:id', async (req, reply) => {
    const auth = requireAuth(req);
    const { id } = req.params as { id: string };
    const { project } = await getProjectAccess(ctx, auth.userId, id);
    return ok(req, reply, {
      id: project.id,
      title: project.title,
      ownerId: project.owner_id,
      headSeq: Number(project.head_seq),
      archivedAt: project.archived_at ? project.archived_at.toISOString() : null,
      deletedAt: project.deleted_at ? project.deleted_at.toISOString() : null
    });
  });
}
