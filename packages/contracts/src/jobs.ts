import { z } from 'zod';

export const JobStatusSchema = z.enum([
  'queued',
  'claimed',
  'dispatching',
  'running',
  'persisting',
  'succeeded',
  'partial',
  'failed',
  'canceled',
  'unknown',
  'abandoned'
]);
export type JobStatus = z.infer<typeof JobStatusSchema>;

export const TERMINAL_JOB_STATUSES: JobStatus[] = ['succeeded', 'partial', 'failed', 'canceled', 'abandoned'];
export const ACTIVE_JOB_STATUSES: JobStatus[] = ['queued', 'claimed', 'dispatching', 'running', 'persisting', 'unknown'];

export const JobErrorCategorySchema = z.enum([
  'auth',
  'invalidParams',
  'contentRejected',
  'rateLimited',
  'timeout',
  'upstreamError',
  'noImage',
  'storage',
  'quota',
  'canceled',
  'unknown'
]);
export type JobErrorCategory = z.infer<typeof JobErrorCategorySchema>;

export const JobUsageSchema = z.object({
  images: z.number().int(),
  estimatedAmount: z.string().nullable(),
  reportedAmount: z.string().nullable(),
  currency: z.string().nullable(),
  source: z.enum(['estimate', 'reported', 'unknown'])
});

export const JobSchema = z.object({
  id: z.string().uuid(),
  projectId: z.string().uuid(),
  nodeId: z.string().uuid(),
  userId: z.string().uuid(),
  userName: z.string(),
  requestId: z.string().uuid(),
  status: JobStatusSchema,
  attempt: z.number().int(),
  modelAlias: z.string(),
  channelName: z.string(),
  requestedCount: z.number().int(),
  outputRev: z.number().int(),
  errorCategory: JobErrorCategorySchema.nullable(),
  errorMessage: z.string().nullable(),
  warnings: z.array(z.string()),
  resultVersionIds: z.array(z.string().uuid()),
  upstreamId: z.string().nullable(),
  usage: JobUsageSchema.nullable(),
  cancelRequested: z.boolean(),
  createdAt: z.string(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable()
});
export type JobDTO = z.infer<typeof JobSchema>;

export const CreateJobSchema = z
  .object({
    requestId: z.string().uuid(),
    expectedContentRev: z.number().int().min(0),
    expectedInputVersionIds: z.array(z.string().uuid()).max(8).optional(),
    count: z.number().int().min(1).max(4).optional()
  })
  .strict();
