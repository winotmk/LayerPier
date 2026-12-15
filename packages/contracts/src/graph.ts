import { z } from 'zod';

export const NodeTypeSchema = z.enum(['asset', 'generate', 'note']);
export type NodeType = z.infer<typeof NodeTypeSchema>;

export const EdgeModeSchema = z.enum(['follow', 'pinned']);
export type EdgeMode = z.infer<typeof EdgeModeSchema>;

export const MAX_REFERENCE_IMAGES_PER_NODE = 5;

/** 生图节点参数。字段集合受模型能力约束，服务端按能力再次校验。 */
export const GenerateParamsSchema = z
  .object({
    prompt: z.string().max(4000).default(''),
    negativePrompt: z.string().max(2000).optional(),
    size: z.string().max(64).optional(),
    quality: z.string().max(64).optional(),
    count: z.number().int().min(1).max(4).default(1),
    referenceLimit: z.number().int().min(1).max(MAX_REFERENCE_IMAGES_PER_NODE).optional(),
    seed: z.number().int().min(0).max(2147483647).optional(),
    transparent: z.boolean().optional()
  })
  .strict();
export type GenerateParams = z.infer<typeof GenerateParamsSchema>;

export const NoteParamsSchema = z.object({ text: z.string().max(4000).default('') }).strict();
export const AssetParamsSchema = z.object({}).strict();

export const NodeParamsSchema = z.union([GenerateParamsSchema, NoteParamsSchema, AssetParamsSchema]);
export type NodeParams = GenerateParams | { text: string } | Record<string, never>;

export const NodeSchema = z.object({
  id: z.string().uuid(),
  projectId: z.string().uuid(),
  type: NodeTypeSchema,
  name: z.string(),
  x: z.number(),
  y: z.number(),
  params: z.record(z.unknown()),
  modelId: z.string().uuid().nullable(),
  currentVersionId: z.string().uuid().nullable(),
  contentRev: z.number().int(),
  layoutRev: z.number().int(),
  outputRev: z.number().int(),
  nextVersion: z.number().int(),
  deletedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string()
});
export type NodeDTO = z.infer<typeof NodeSchema>;

export const EdgeSchema = z.object({
  id: z.string().uuid(),
  projectId: z.string().uuid(),
  sourceId: z.string().uuid(),
  targetId: z.string().uuid(),
  position: z.number().int(),
  mode: EdgeModeSchema,
  pinnedVersionId: z.string().uuid().nullable(),
  rev: z.number().int(),
  deletedAt: z.string().nullable()
});
export type EdgeDTO = z.infer<typeof EdgeSchema>;

/** 画布初始快照：同一事务内读取，保证一致性。 */
export const SnapshotSchema = z.object({
  projectId: z.string().uuid(),
  headSeq: z.number().int(),
  nodes: z.array(NodeSchema),
  edges: z.array(EdgeSchema),
  versions: z.array(z.lazy(() => z.any())),
  jobs: z.array(z.any()),
  role: z.enum(['viewer', 'editor', 'owner']),
  archived: z.boolean(),
  protocolVersion: z.number().int()
});
export type Snapshot = z.infer<typeof SnapshotSchema>;

/** ---------------- 命令信封 ---------------- */
export const CommandTypeSchema = z.enum([
  'node.create',
  'node.createWithInputs',
  'node.patch',
  'node.edit',
  'node.moveMany',
  'node.delete',
  'node.restore',
  'node.restoreConfig',
  'asset.attach',
  'edge.connect',
  'edge.reorder',
  'edge.setMode',
  'edge.remove',
  'version.select',
  'version.delete',
  'project.rename'
]);
export type CommandType = z.infer<typeof CommandTypeSchema>;

const NewNodeFields = {
  id: z.string().uuid().optional(),
  type: NodeTypeSchema,
  name: z.string().min(1).max(120).optional(),
  x: z.number(),
  y: z.number(),
  params: z.record(z.unknown()).optional(),
  modelId: z.string().uuid().nullable().optional()
};

/** 仅提交用户改动的字段。参数值为 null 时恢复默认值。 */
export const NodeEditSchema = z.object({
  nodeId: z.string().uuid(),
  name: z.string().trim().min(1).max(120).optional(),
  modelId: z.string().uuid().nullable().optional(),
  params: z.record(z.union([z.string(), z.number(), z.boolean(), z.null()])).optional()
}).strict();
export type NodeEdit = z.infer<typeof NodeEditSchema>;

export const CommandPayloadSchemas = {
  'node.create': z
    .object({ ...NewNodeFields, fileId: z.string().uuid().optional() })
    .strict()
    .refine((node) => !node.fileId || node.type === 'asset', {
      path: ['fileId'],
      message: '只有素材节点可以绑定上传文件'
    }),
  'node.createWithInputs': z
    .object({
      node: z.object(NewNodeFields).strict(),
      inputs: z
        .array(
          z
            .object({
              sourceId: z.string().uuid(),
              position: z.number().int().min(0).optional(),
              mode: EdgeModeSchema.optional(),
              pinnedVersionId: z.string().uuid().nullable().optional()
            })
            .strict()
        )
        .max(8)
    })
    .strict(),
  'node.patch': z
    .object({
      nodeId: z.string().uuid(),
      name: z.string().min(1).max(120).optional(),
      params: z.record(z.unknown()).optional(),
      modelId: z.string().uuid().nullable().optional()
    })
    .strict(),
  'node.edit': z.object({ edits: z.array(NodeEditSchema).min(1).max(300) }).strict(),
  'node.moveMany': z
    .object({
      moves: z.array(z.object({ nodeId: z.string().uuid(), x: z.number(), y: z.number() }).strict()).min(1).max(300)
    })
    .strict(),
  'node.delete': z.object({ nodeId: z.string().uuid() }).strict(),
  'node.restore': z.object({ nodeId: z.string().uuid() }).strict(),
  'node.restoreConfig': z
    .object({
      nodeId: z.string().uuid(),
      versionId: z.string().uuid(),
      withInputs: z.boolean().default(false)
    })
    .strict(),
  'asset.attach': z.object({ nodeId: z.string().uuid(), fileId: z.string().uuid() }).strict(),
  'edge.connect': z
    .object({
      id: z.string().uuid().optional(),
      sourceId: z.string().uuid(),
      targetId: z.string().uuid(),
      position: z.number().int().min(0).optional(),
      mode: EdgeModeSchema.optional(),
      pinnedVersionId: z.string().uuid().nullable().optional()
    })
    .strict(),
  'edge.reorder': z.object({ targetId: z.string().uuid(), edgeIds: z.array(z.string().uuid()).min(0).max(8) }).strict(),
  'edge.setMode': z
    .object({ edgeId: z.string().uuid(), mode: EdgeModeSchema, pinnedVersionId: z.string().uuid().nullable().optional() })
    .strict(),
  'edge.remove': z.object({ edgeId: z.string().uuid() }).strict(),
  'version.select': z.object({ nodeId: z.string().uuid(), versionId: z.string().uuid() }).strict(),
  'version.delete': z.object({ nodeId: z.string().uuid(), versionId: z.string().uuid() }).strict(),
  'project.rename': z.object({ title: z.string().trim().min(1).max(120) }).strict()
} as const;

export const CommandEnvelopeSchema = z
  .object({
    opId: z.string().uuid(),
    projectId: z.string().uuid(),
    baseSeq: z.number().int().min(0),
    type: CommandTypeSchema,
    payload: z.record(z.unknown()),
    /** 涉及对象的期望修订号：nodeId -> contentRev 或 layoutRev，edgeId -> rev。 */
    expectedRevs: z.record(z.string(), z.number().int().min(0)).optional(),
    leaseId: z.string().uuid().optional()
  })
  .strict();
export type CommandEnvelope = z.infer<typeof CommandEnvelopeSchema>;

export const CommandResultSchema = z.object({
  opId: z.string().uuid(),
  seq: z.number().int(),
  changes: z.array(z.any()),
  headSeq: z.number().int(),
  deduped: z.boolean(),
  warnings: z.array(z.string()).optional()
});
export type CommandResult = z.infer<typeof CommandResultSchema>;

/** ---------------- 事件 ---------------- */
export const EventKindSchema = z.enum([
  'node.created',
  'node.patched',
  'node.moved',
  'node.deleted',
  'node.restored',
  'edge.created',
  'edge.removed',
  'edge.reordered',
  'edge.modeChanged',
  'version.created',
  'version.selected',
  'version.deleted',
  'job.updated',
  'project.renamed',
  'member.changed',
  'project.metaChanged'
]);
export type EventKind = z.infer<typeof EventKindSchema>;

export const ProjectEventSchema = z.object({
  projectId: z.string().uuid(),
  seq: z.number().int(),
  opId: z.string().uuid().nullable(),
  actorId: z.string().uuid().nullable(),
  kind: EventKindSchema,
  payload: z.record(z.unknown()),
  createdAt: z.string()
});
export type ProjectEvent = z.infer<typeof ProjectEventSchema>;

export const EventsResponseSchema = z.object({
  events: z.array(ProjectEventSchema),
  headSeq: z.number().int(),
  resetRequired: z.boolean()
});
export type EventsResponse = z.infer<typeof EventsResponseSchema>;

/** ---------------- 租约与在线状态 ---------------- */
export const LeaseSchema = z.object({
  nodeId: z.string().uuid(),
  userId: z.string().uuid(),
  displayName: z.string(),
  tabId: z.string(),
  leaseId: z.string().uuid(),
  expiresAt: z.string()
});
export type Lease = z.infer<typeof LeaseSchema>;

export const AcquireLeasesSchema = z
  .object({ nodeIds: z.array(z.string().uuid()).min(1).max(300), tabId: z.string().min(1).max(100) })
  .strict();

export const PresenceUserSchema = z.object({
  userId: z.string().uuid(),
  displayName: z.string(),
  avatarUrl: z.string().nullable(),
  tabId: z.string(),
  selection: z.array(z.string().uuid()),
  cursor: z.object({ x: z.number(), y: z.number() }).nullable(),
  dragging: z
    .object({ nodeIds: z.array(z.string().uuid()), dx: z.number(), dy: z.number(), dragId: z.string() })
    .nullable()
});
export type PresenceUser = z.infer<typeof PresenceUserSchema>;
