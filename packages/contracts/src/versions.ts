import { z } from 'zod';
import { EdgeModeSchema } from './graph.js';

export const VersionInputSchema = z.object({
  position: z.number().int(),
  sourceVersionId: z.string().uuid(),
  sourceNodeId: z.string().uuid(),
  originalMode: EdgeModeSchema
});
export type VersionInput = z.infer<typeof VersionInputSchema>;

export const VersionConfigSnapshotSchema = z.object({
  prompt: z.string(),
  negativePrompt: z.string().optional(),
  size: z.string().optional(),
  quality: z.string().optional(),
  count: z.number().int(),
  seed: z.number().optional(),
  transparent: z.boolean().optional(),
  modelAlias: z.string(),
  modelExternalId: z.string(),
  channelName: z.string(),
  protocol: z.string(),
  adapterVersion: z.string(),
  modelRevisionId: z.string().uuid()
});
export type VersionConfigSnapshot = z.infer<typeof VersionConfigSnapshotSchema>;

export const VersionSchema = z.object({
  id: z.string().uuid(),
  nodeId: z.string().uuid(),
  projectId: z.string().uuid(),
  number: z.number().int(),
  fileId: z.string().uuid(),
  thumbUrl: z.string(),
  previewUrl: z.string(),
  originalUrl: z.string(),
  width: z.number().int(),
  height: z.number().int(),
  bytes: z.number().int(),
  jobId: z.string().uuid().nullable(),
  outputIndex: z.number().int().nullable(),
  creatorId: z.string().uuid().nullable(),
  creatorName: z.string().nullable(),
  configSnapshot: VersionConfigSnapshotSchema.nullable(),
  inputHash: z.string().nullable(),
  inputs: z.array(VersionInputSchema),
  basedOnOldConfig: z.boolean(),
  createdAt: z.string()
});
export type VersionDTO = z.infer<typeof VersionSchema>;

/** 节点失效状态，供画布与参数面板展示。 */
export const NodeStatusSchema = z.object({
  nodeId: z.string().uuid(),
  kind: z.enum(['ok', 'needsGenerate', 'missingInput', 'invalidConfig', 'upstreamUpdated', 'upstreamChainIncomplete', 'paramsChanged']),
  reasons: z.array(
    z.object({
      kind: z.enum(['upstreamChainIncomplete', 'upstreamUpdated', 'paramsChanged', 'missingInput', 'invalidConfig', 'needsGenerate']),
      message: z.string(),
      nodeId: z.string().uuid().optional()
    })
  ),
  inputSignature: z.string().nullable(),
  currentVersionInputHash: z.string().nullable(),
  draftDirty: z.boolean()
});
export type NodeStatus = z.infer<typeof NodeStatusSchema>;
