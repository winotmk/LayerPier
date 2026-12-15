import { existsSync } from 'node:fs';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import { Server as SocketServer } from 'socket.io';
import { AppError } from '@aiw/domain';
import type { AppContext } from './context.js';
import { newTraceId, toAppError } from './http.js';
import { SESSION_COOKIE, resolveSession } from './auth/session.js';
import { registerRoutes } from './routes/index.js';
import { cleanupOrphanFiles } from './services/files.js';
import { purgeExpiredLeases } from './services/leases.js';
import { runRetention } from './services/retention.js';

export async function buildApp(ctx: AppContext): Promise<FastifyInstance> {
  const webDist = process.env.AIW_WEB_DIST ?? join(process.cwd(), 'apps', 'web', 'dist');
  const app = Fastify({
    logger: ctx.cfg.nodeEnv === 'test' ? false : {
      level: ctx.cfg.logLevel,
      // OAuth 回调的查询字符串包含一次性授权码。
      serializers: { req: req => ({ method: req.method, url: req.url?.split('?')[0] }) }
    },
    bodyLimit: ctx.cfg.maxUploadMib * 1024 * 1024 + 1024 * 1024,
    trustProxy: true
  });

  await app.register(cookie);
  await app.register(multipart, { limits: { fileSize: ctx.cfg.maxUploadMib * 1024 * 1024, files: 1 } });

  app.addHook('onRequest', async (req, reply) => {
    req.traceId = newTraceId();
    reply.header('x-trace-id', req.traceId);
    const token = req.cookies[SESSION_COOKIE];
    if (token) {
      const auth = await resolveSession(ctx, token).catch(() => null);
      if (auth) req.auth = auth;
    }
  });

  app.setErrorHandler((error, req, reply) => {
    const appErr = toAppError(error);
    if (appErr.status >= 500) req.log.error({ err: error, traceId: req.traceId }, '请求失败');
    if (appErr.retryAfter) reply.header('retry-after', String(appErr.retryAfter));
    return reply.code(appErr.status).send({
      code: appErr.code,
      message: appErr.message,
      traceId: req.traceId,
      ...(appErr.fieldErrors ? { fieldErrors: appErr.fieldErrors } : {}),
      ...(appErr.currentRev ? { currentRev: appErr.currentRev } : {}),
      ...(appErr.details ? { details: appErr.details } : {})
    });
  });

  app.setNotFoundHandler(async (req, reply) => {
    if (req.url.startsWith('/api/')) {
      return reply.code(404).send({ code: 'NOT_FOUND', message: '接口不存在', traceId: req.traceId });
    }
    // 单页应用回退
    if (existsSync(join(webDist, 'index.html'))) return reply.sendFile('index.html');
    return reply.code(404).send({ code: 'NOT_FOUND', message: '前端资源未构建', traceId: req.traceId });
  });

  registerRoutes(app, ctx);

  if (existsSync(join(webDist, 'index.html'))) {
    await app.register(fastifyStatic, { root: webDist, prefix: '/', index: ['index.html'] });
  }

  const io = new SocketServer(app.server, {
    path: '/socket.io',
    serveClient: false,
    cors: { origin: ctx.cfg.allowedOrigins, credentials: true },
    pingInterval: 20_000,
    pingTimeout: 20_000
  });
  ctx.hub.attach(io);

  // 后台清理：过期租约与无引用文件
  const timer = setInterval(() => {
    void purgeExpiredLeases(ctx).catch(() => undefined);
    void cleanupOrphanFiles(ctx).catch(() => undefined);
  }, 60_000);
  timer.unref?.();

  // 保留期清理：每小时一次
  const retentionTimer = setInterval(() => {
    void runRetention(ctx).catch(() => undefined);
  }, 3600_000);
  retentionTimer.unref?.();

  app.addHook('onClose', async () => {
    clearInterval(timer);
    clearInterval(retentionTimer);
    ctx.hub.stop();
    io.close();
  });

  void AppError;
  return app;
}
