import { z } from 'zod';
import { LeaseSchema, PresenceUserSchema, ProjectEventSchema } from './graph.js';

/** 协议版本：客户端与服务端不一致时拒绝加入房间并要求刷新。 */
export const PROTOCOL_VERSION = 1;

export const ClientEvents = {
  projectJoin: 'project.join',
  projectLeave: 'project.leave',
  presenceUpdate: 'presence.update',
  dragPreview: 'drag.preview'
} as const;

export const ServerEvents = {
  projectJoined: 'project.joined',
  projectEvent: 'project.event',
  presenceChanged: 'presence.changed',
  leaseChanged: 'lease.changed',
  projectRevoked: 'project.revoked',
  catalogChanged: 'catalog.changed',
  syncHead: 'sync.head'
} as const;

export const ProjectJoinSchema = z.object({ projectId: z.string().uuid(), lastSeq: z.number().int().min(0).optional() }).strict();
export const PresenceUpdateSchema = z
  .object({
    projectId: z.string().uuid(),
    selection: z.array(z.string().uuid()).max(300).default([]),
    cursor: z.object({ x: z.number(), y: z.number() }).nullable().optional()
  })
  .strict();
export const DragPreviewSchema = z
  .object({
    projectId: z.string().uuid(),
    dragId: z.string().min(1).max(80),
    nodeIds: z.array(z.string().uuid()).max(300),
    dx: z.number(),
    dy: z.number(),
    ended: z.boolean().default(false)
  })
  .strict();

export const ProjectJoinedSchema = z.object({ projectId: z.string().uuid(), headSeq: z.number().int(), protocolVersion: z.number().int() });
export const PresenceChangedSchema = z.object({ projectId: z.string().uuid(), users: z.array(PresenceUserSchema) });
export const LeaseChangedSchema = z.object({ projectId: z.string().uuid(), nodeId: z.string().uuid(), lease: LeaseSchema.nullable() });
export const ProjectRevokedSchema = z.object({ projectId: z.string().uuid(), reason: z.string() });
export const CatalogChangedSchema = z.object({ revision: z.string() });
export const SyncHeadSchema = z.object({ projectId: z.string().uuid(), headSeq: z.number().int() });
export type ServerEventMap = {
  'project.joined': z.infer<typeof ProjectJoinedSchema>;
  'project.event': z.infer<typeof ProjectEventSchema>;
  'presence.changed': z.infer<typeof PresenceChangedSchema>;
  'lease.changed': z.infer<typeof LeaseChangedSchema>;
  'project.revoked': z.infer<typeof ProjectRevokedSchema>;
  'catalog.changed': z.infer<typeof CatalogChangedSchema>;
  'sync.head': z.infer<typeof SyncHeadSchema>;
};
