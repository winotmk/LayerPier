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
  localAccounts: z.array(z.object({ openId: z.string(), label: z.string() })),
  feishuOrigin: z.string(),
  missing: z.array(z.string()),
  tenantHint: z.string().nullable()
});
export type AuthStatus = z.infer<typeof AuthStatusSchema>;

export const SaveFeishuSchema = z.object({
  appId: z.string().trim().regex(/^cli_[a-zA-Z0-9_-]{1,120}$/),
  appSecret: z.string().trim().min(1).max(512).optional(),
  tenantKey: z.string().trim().regex(/^[a-zA-Z0-9_-]{1,128}$/),
  enabled: z.boolean()
}).strict();
export type SaveFeishu = z.infer<typeof SaveFeishuSchema>;

export interface FeishuSettings extends Omit<SaveFeishu, 'appSecret'> {
  secretConfigured: boolean;
  callbackUrl: string;
  source: 'database' | 'environment' | 'none';
}
