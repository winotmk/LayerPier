import { randomUUID } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { AppError } from '@aiw/domain';
import type { z, ZodTypeAny } from 'zod';

declare module 'fastify' {
  interface FastifyRequest {
    traceId: string;
    auth?: AuthContext;
  }
}

export interface AuthContext {
  userId: string;
  sessionId: string;
  csrfToken: string;
  platformRole: 'member' | 'admin';
  displayName: string;
  tenantKey: string;
  openId: string;
  dailyImageLimit: number | null;
}

export function newTraceId(): string {
  return randomUUID().replace(/-/g, '').slice(0, 24);
}

export function ok<T>(req: FastifyRequest, reply: FastifyReply, data: T, extra: { headSeq?: number; nextCursor?: string | null } = {}) {
  return reply.send({ data, traceId: req.traceId, ...extra });
}

export function parse<T extends ZodTypeAny>(schema: T, value: unknown): z.output<T> {
  const res = schema.safeParse(value);
  if (!res.success) {
    throw new AppError('UNPROCESSABLE', '请求参数不合法', {
      fieldErrors: res.error.issues.map((i) => ({ field: i.path.join('.') || '(root)', message: i.message }))
    });
  }
  return res.data;
}

/** 未知字段一律拒绝，避免客户端提交未约定内容。 */
export function parseStrict<T extends ZodTypeAny>(schema: T, value: unknown): z.output<T> {
  return parse(schema, value);
}

export function toAppError(e: unknown): AppError {
  if (e instanceof AppError) return e;
  if (e instanceof Error && e.name === 'ZodError') {
    return new AppError('UNPROCESSABLE', '请求参数不合法');
  }
  const msg = e instanceof Error ? e.message : '未知错误';
  return new AppError('INTERNAL', `服务内部错误：${msg}`);
}
