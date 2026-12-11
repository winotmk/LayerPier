import { z } from 'zod';
import { ProjectRoleSchema } from './common.js';

export const ProjectSummarySchema = z.object({
  id: z.string().uuid(),
  title: z.string(),
  ownerId: z.string().uuid(),
  role: ProjectRoleSchema,
  headSeq: z.number().int(),
  coverVersionId: z.string().uuid().nullable(),
  coverThumbUrl: z.string().nullable(),
  archivedAt: z.string().nullable(),
  deletedAt: z.string().nullable(),
  favorite: z.boolean(),
  lastOpenedAt: z.string().nullable(),
  memberCount: z.number().int(),
  nodeCount: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string()
});
export type ProjectSummary = z.infer<typeof ProjectSummarySchema>;

export const CreateProjectSchema = z.object({ title: z.string().trim().min(1).max(120) }).strict();
export const PatchProjectSchema = z
  .object({
    title: z.string().trim().min(1).max(120).optional(),
    coverVersionId: z.string().uuid().nullable().optional(),
    archived: z.boolean().optional(),
    favorite: z.boolean().optional()
  })
  .strict();
export const TransferProjectSchema = z.object({ newOwnerId: z.string().uuid() }).strict();

export const MemberSchema = z.object({
  userId: z.string().uuid(),
  displayName: z.string(),
  avatarUrl: z.string().nullable(),
  accountTag: z.string(),
  role: ProjectRoleSchema,
  disabled: z.boolean()
});
export type Member = z.infer<typeof MemberSchema>;

export const DirectoryEntrySchema = z.object({
  userId: z.string().uuid(),
  displayName: z.string(),
  avatarUrl: z.string().nullable(),
  accountTag: z.string()
});
export type DirectoryEntry = z.infer<typeof DirectoryEntrySchema>;

export const PutMemberSchema = z.object({ role: z.enum(['viewer', 'editor']) }).strict();

export const ProjectListFilterSchema = z.object({
  scope: z.enum(['recent', 'mine', 'shared', 'trash', 'all']).default('all'),
  q: z.string().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
  cursor: z.string().max(200).optional()
});
