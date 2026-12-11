import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context.js';
import { ok } from '../http.js';
import { assertCsrf, requireAuth } from '../auth/session.js';
import { readFileVariant, uploadFile, type FileVariant } from '../services/files.js';
import { err } from '@aiw/domain';

const VARIANTS: FileVariant[] = ['thumb', 'preview', 'original', 'work'];

export function registerFileRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.post('/api/v1/projects/:id/files', async (req, reply) => {
    const auth = requireAuth(req);
    assertCsrf(req, ctx);
    const { id } = req.params as { id: string };
    const file = await req.file({ limits: { fileSize: ctx.cfg.maxUploadMib * 1024 * 1024, files: 1 } });
    if (!file) throw err.unprocessable('请选择要上传的图片');
    let buffer: Buffer;
    try {
      buffer = await file.toBuffer();
    } catch (e) {
      if ((e as { code?: string }).code === 'FST_REQ_FILE_TOO_LARGE') {
        throw err.tooLarge(`文件超过上限 ${ctx.cfg.maxUploadMib} MiB`);
      }
      throw e;
    }
    const dto = await uploadFile(ctx, auth, id, buffer);
    return reply.code(201).send({ data: dto, traceId: req.traceId });
  });

  app.get('/api/v1/files/:id', async (req, reply) => {
    const auth = requireAuth(req);
    const { id } = req.params as { id: string };
    const variant = ((req.query as { variant?: string }).variant ?? 'preview') as FileVariant;
    if (!VARIANTS.includes(variant)) throw err.unprocessable('未知的图片规格');
    const { buffer, mime, etag } = await readFileVariant(ctx, auth, id, variant);

    if (req.headers['if-none-match'] === etag) {
      return reply.code(304).send();
    }
    return reply
      .header('content-type', mime)
      .header('etag', etag)
      .header('cache-control', 'private, max-age=3600')
      .header('x-content-type-options', 'nosniff')
      .send(buffer);
  });
}
