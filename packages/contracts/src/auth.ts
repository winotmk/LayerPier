import { z } from 'zod';
import { PlatformRoleSchema } from './common.js';

export const SessionUserSchema = z.object({
  id: z.string().uuid(),
  displayName: z.string(),
  avatarUrl: z.string().nullable(),
  platformRole: PlatformRoleSchema,
  tenantKey: z.string(),
  openId: z.string(),
  accountTag: z.string(),
  dailyImageLimit: z.number().int().nullable(),
  disabledAt: z.string().nullable()
});
export type SessionUser = z.infer<typeof SessionUserSchema>;

export const MeResponseSchema = z.object({
  user: SessionUserSchema,
  csrfToken: z.string(),
  protocolVersion: z.number().int()
});
export type MeResponse = z.infer<typeof MeResponseSchema>;

/** 登录前的环境说明，缺配置时用于部署检查项。 */
export const AuthStatusSchema = z.object({
  feishuConfigured: z.boolean(),
  devMockEnabled: z.boolean(),
  missing: z.array(z.string()),
  tenantHint: z.string().nullable()
});
export type AuthStatus = z.infer<typeof AuthStatusSchema>;
