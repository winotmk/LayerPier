import type { ErrorCode } from '@aiw/contracts';

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly fieldErrors?: Array<{ field: string; message: string }>;
  readonly currentRev?: Record<string, number>;
  readonly retryAfter?: number;
  readonly details?: Record<string, unknown>;

  constructor(
    code: ErrorCode,
    message: string,
    opts: {
      status?: number;
      fieldErrors?: Array<{ field: string; message: string }>;
      currentRev?: Record<string, number>;
      retryAfter?: number;
      details?: Record<string, unknown>;
    } = {}
  ) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.status = opts.status ?? defaultStatus(code);
    this.fieldErrors = opts.fieldErrors;
    this.currentRev = opts.currentRev;
    this.retryAfter = opts.retryAfter;
    this.details = opts.details;
  }
}

const STATUS: Record<ErrorCode, number> = {
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  PAYLOAD_TOO_LARGE: 413,
  UNPROCESSABLE: 422,
  LOCKED: 423,
  RATE_LIMITED: 429,
  SERVICE_UNAVAILABLE: 503,
  INTERNAL: 500
};

export function defaultStatus(code: ErrorCode): number {
  return STATUS[code];
}

export const err = {
  badRequest: (m: string, o = {}) => new AppError('BAD_REQUEST', m, o),
  unauthorized: (m = '请先登录') => new AppError('UNAUTHORIZED', m),
  forbidden: (m = '没有权限执行该操作') => new AppError('FORBIDDEN', m),
  notFound: (m = '资源不存在或不可见') => new AppError('NOT_FOUND', m),
  conflict: (m: string, o = {}) => new AppError('CONFLICT', m, o),
  tooLarge: (m: string) => new AppError('PAYLOAD_TOO_LARGE', m),
  unprocessable: (m: string, o = {}) => new AppError('UNPROCESSABLE', m, o),
  locked: (m: string, o = {}) => new AppError('LOCKED', m, o),
  rateLimited: (m: string, retryAfter?: number) => new AppError('RATE_LIMITED', m, { retryAfter }),
  unavailable: (m: string) => new AppError('SERVICE_UNAVAILABLE', m)
};
