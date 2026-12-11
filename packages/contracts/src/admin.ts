import { z } from 'zod';
import { ModelCapabilitiesSchema, ModelDefaultsSchema, ModelPriceSchema } from './catalog.js';
import { JobStatusSchema } from './jobs.js';

export const ProtocolSchema = z.enum(['openai-images', 'gemini', 'mock']);
export type Protocol = z.infer<typeof ProtocolSchema>;

export const ChannelLimitsSchema = z.object({
  timeoutMs: z.number().int().min(1000).max(600000).default(180000),
  concurrency: z.number().int().min(1).max(16).default(2),
  requestsPerMinute: z.number().int().min(1).max(600).default(30)
});

export const AdminChannelSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  protocol: ProtocolSchema,
  baseUrl: z.string(),
  enabled: z.boolean(),
  limits: ChannelLimitsSchema,
  secretConfigured: z.boolean(),
  secretUpdatedAt: z.string().nullable(),
  lastCheckAt: z.string().nullable(),
  lastCheckOk: z.boolean().nullable(),
  lastCheckMessage: z.string().nullable(),
  revision: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string()
});
export type AdminChannel = z.infer<typeof AdminChannelSchema>;

export const CreateChannelSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    protocol: ProtocolSchema,
    baseUrl: z.string().trim().min(1).max(300),
    limits: ChannelLimitsSchema.partial().optional()
  })
  .strict();

export const PatchChannelSchema = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    baseUrl: z.string().trim().min(1).max(300).optional(),
    enabled: z.boolean().optional(),
    limits: ChannelLimitsSchema.partial().optional()
  })
  .strict();

export const SetSecretSchema = z.object({ secret: z.string().min(1).max(2000) }).strict();

export const AdminModelSchema = z.object({
  id: z.string().uuid(),
  channelId: z.string().uuid(),
  channelName: z.string(),
  protocol: ProtocolSchema,
  alias: z.string(),
  externalId: z.string(),
  enabled: z.boolean(),
  published: z.boolean(),
  sort: z.number().int(),
  capabilities: ModelCapabilitiesSchema,
  defaults: ModelDefaultsSchema,
  price: ModelPriceSchema.nullable(),
  revisionId: z.string().uuid(),
  revision: z.number().int(),
  referenced: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string()
});
export type AdminModel = z.infer<typeof AdminModelSchema>;

export const CreateModelSchema = z
  .object({
    channelId: z.string().uuid(),
    alias: z.string().trim().min(1).max(80),
    externalId: z.string().trim().min(1).max(160),
    capabilities: ModelCapabilitiesSchema,
    defaults: ModelDefaultsSchema.default({}),
    price: ModelPriceSchema.nullable().optional(),
    sort: z.number().int().default(100)
  })
  .strict();

export const PatchModelSchema = z
  .object({
    alias: z.string().trim().min(1).max(80).optional(),
    externalId: z.string().trim().min(1).max(160).optional(),
    enabled: z.boolean().optional(),
    capabilities: ModelCapabilitiesSchema.optional(),
    defaults: ModelDefaultsSchema.optional(),
    price: ModelPriceSchema.nullable().optional(),
    sort: z.number().int().optional()
  })
  .strict();

export const ModelTestSchema = z
  .object({
    prompt: z.string().min(1).max(2000),
    imageFileId: z.string().uuid().optional(),
    paidConfirmed: z.boolean().default(false)
  })
  .strict();

export const AdminUserSchema = z.object({
  id: z.string().uuid(),
  displayName: z.string(),
  avatarUrl: z.string().nullable(),
  accountTag: z.string(),
  platformRole: z.enum(['member', 'admin']),
  disabledAt: z.string().nullable(),
  dailyImageLimit: z.number().int().nullable(),
  lastLoginAt: z.string().nullable(),
  createdAt: z.string()
});
export type AdminUser = z.infer<typeof AdminUserSchema>;

export const PatchAdminUserSchema = z
  .object({
    platformRole: z.enum(['member', 'admin']).optional(),
    disabled: z.boolean().optional(),
    dailyImageLimit: z.number().int().min(0).max(10000).nullable().optional()
  })
  .strict();

export type AuditEntry = z.infer<typeof AuditEntrySchema>;

export const AuditEntrySchema = z.object({
  id: z.string().uuid(),
  actorId: z.string().uuid().nullable(),
  actorName: z.string().nullable(),
  action: z.string(),
  resourceType: z.string(),
  resourceId: z.string().nullable(),
  redactedDiff: z.record(z.unknown()),
  traceId: z.string().nullable(),
  createdAt: z.string()
});

export type UsageRow = z.infer<typeof UsageRowSchema>;

export const UsageRowSchema = z.object({
  userId: z.string().uuid().nullable(),
  userName: z.string().nullable(),
  projectId: z.string().uuid().nullable(),
  channelId: z.string().uuid().nullable(),
  channelName: z.string().nullable(),
  modelAlias: z.string().nullable(),
  status: JobStatusSchema,
  jobs: z.number().int(),
  requestedImages: z.number().int(),
  succeededImages: z.number().int(),
  estimatedAmount: z.string().nullable(),
  reportedAmount: z.string().nullable(),
  unknownAmountJobs: z.number().int(),
  currency: z.string().nullable()
});

export const AdminHealthSchema = z.object({
  appVersion: z.string(),
  migrationVersion: z.string().nullable(),
  queueLength: z.number().int(),
  oldestQueuedAgeSec: z.number().int().nullable(),
  workerHeartbeatAt: z.string().nullable(),
  workerAlive: z.boolean(),
  dataVolumeFreeBytes: z.number().int().nullable(),
  dataVolumeTotalBytes: z.number().int().nullable(),
  diskWarning: z.enum(['ok', 'low', 'critical']),
  lastBackupAt: z.string().nullable(),
  uploadsPaused: z.boolean(),
  activeJobs: z.number().int()
});

export type AdminHealth = z.infer<typeof AdminHealthSchema>;

export const ResolveJobSchema = z
  .object({
    action: z.enum(['markFailed', 'abandon', 'markSucceeded']),
    reason: z.string().min(3).max(500),
    versionIds: z.array(z.string().uuid()).optional()
  })
  .strict();
