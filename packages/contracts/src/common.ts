import { z } from 'zod';

/** 平台角色与项目角色。权限矩阵见计划书 3.2。 */
export const PlatformRoleSchema = z.enum(['member', 'admin']);
export type PlatformRole = z.infer<typeof PlatformRoleSchema>;

export const ProjectRoleSchema = z.enum(['viewer', 'editor', 'owner']);
export type ProjectRole = z.infer<typeof ProjectRoleSchema>;

/** 项目角色的权限等级，仅用于比较，不作为权限来源。 */
export const PROJECT_ROLE_RANK: Record<ProjectRole, number> = { viewer: 1, editor: 2, owner: 3 };

export const ErrorCodeSchema = z.enum([
  'BAD_REQUEST',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'NOT_FOUND',
  'CONFLICT',
  'PAYLOAD_TOO_LARGE',
  'UNPROCESSABLE',
  'LOCKED',
  'RATE_LIMITED',
  'SERVICE_UNAVAILABLE',
  'INTERNAL'
]);
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

export const ERROR_STATUS: Record<ErrorCode, number> = {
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

export interface ApiErrorBody {
  code: ErrorCode;
  message: string;
  traceId: string;
  fieldErrors?: Array<{ field: string; message: string }>;
  currentRev?: Record<string, number>;
  retryAfter?: number;
  details?: Record<string, unknown>;
}

export interface ApiSuccess<T> {
  data: T;
  traceId: string;
  headSeq?: number;
  nextCursor?: string | null;
}

export const ListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(30),
  cursor: z.string().max(200).optional()
});
export type ListQuery = z.infer<typeof ListQuerySchema>;

export const UuidSchema = z.string().uuid();

export const IsoDateSchema = z.string().datetime({ offset: true });
