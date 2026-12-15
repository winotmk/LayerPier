import type { FastifyInstance } from 'fastify';
import { SaveStudioModelSchema } from '@aiw/contracts';
import { z } from 'zod';
import { getDefaultModelId } from '../services/catalog.js';
import { err } from '@aiw/domain';
import { getAdapter } from '@aiw/providers';
import type { AppContext } from '../context.js';
import { ok, parse, type AuthContext } from '../http.js';
import { assertCsrf, requireAuth } from '../auth/session.js';
import { loadChannelConfigForCheck } from '../services/admin.js';
import { listStudioModels, saveStudioModel } from '../services/model-settings.js';

function canConfigure(ctx: AppContext, auth: AuthContext) {
  return auth.platformRole === 'admin' ||
    (ctx.cfg.devMockAuth && !ctx.cfg.localAccounts.length && auth.tenantKey === 'dev-tenant');
}

export function registerModelSettingsRoutes(app: FastifyInstance, ctx: AppContext) {
  app.get('/api/v1/settings/models', async (req, reply) => {
    const auth = requireAuth(req);
    return ok(req, reply, {
      models: await listStudioModels(ctx),
      defaultModelId: await getDefaultModelId(ctx, auth.userId),
      canConfigure: canConfigure(ctx, auth),
      allowMock: ctx.cfg.allowLocalUpstream
    });
  });

  app.put('/api/v1/settings/models/default', async (req, reply) => {
    const auth = requireAuth(req);
    assertCsrf(req, ctx);
    const { id } = parse(z.object({ id: z.string().uuid() }).strict(), req.body);
    const result = await ctx.pool.query(
      `update users set default_model_id = m.id from models m join channels c on c.id=m.channel_id
       where users.id=$1 and m.id=$2 and m.published and m.enabled and c.enabled`, [auth.userId, id]);
    if (!result.rowCount) throw err.notFound('模型不可用');
    return ok(req, reply, { id });
  });

  app.put('/api/v1/settings/models', async (req, reply) => {
    const auth = requireAuth(req);
    assertCsrf(req, ctx);
    if (!canConfigure(ctx, auth)) throw err.forbidden('请由管理员修改共享模型配置');
    const model = parse(SaveStudioModelSchema, req.body);
    await saveStudioModel(ctx, auth, model);
    return ok(req, reply, { id: model.id });
  });

  app.post('/api/v1/settings/models/:id/check', async (req, reply) => {
    const auth = requireAuth(req);
    assertCsrf(req, ctx);
    if (!canConfigure(ctx, auth)) throw err.forbidden('请由管理员检查共享模型配置');
    const { id } = req.params as { id: string };
    const model = (await listStudioModels(ctx)).find((item) => item.id === id);
    if (!model) throw err.notFound('模型不可用');
    const config = await loadChannelConfigForCheck(ctx, model.channelId);
    const result = await getAdapter(ctx.adapters, config.protocol).checkConfig(config, AbortSignal.timeout(20000));
    return ok(req, reply, result);
  });
}
