import { z } from 'zod';

export const ProtocolSchema = z.enum(['openai-images', 'gemini', 'minimax-h3-image', 'mock']);
export type Protocol = z.infer<typeof ProtocolSchema>;

export const SizeOptionSchema = z.object({
  id: z.string(),
  label: z.string(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  ratio: z.string().optional()
});
export type SizeOption = z.infer<typeof SizeOptionSchema>;

export const QualityOptionSchema = z.object({ id: z.string(), label: z.string() });
export type QualityOption = z.infer<typeof QualityOptionSchema>;

/** 模型能力：适配器可实现范围与管理员设置的交集。 */
export const ModelCapabilitiesSchema = z.object({
  textToImage: z.boolean(),
  imageToImage: z.boolean(),
  maxReferenceImages: z.number().int().min(0).max(8),
  allowedFormats: z.array(z.enum(['png', 'jpeg', 'webp'])).min(1),
  sizes: z.array(SizeOptionSchema).min(1),
  quality: z.array(QualityOptionSchema).default([]),
  maxOutputs: z.number().int().min(1).max(4),
  supportsSeed: z.boolean(),
  supportsNegativePrompt: z.boolean(),
  supportsTransparentBackground: z.boolean(),
  /** 供应商要求的具体尺寸时，缩放或补边策略必须明确展示。 */
  requiresExactSize: z.boolean().default(false),
  fitPolicy: z.enum(['scale', 'pad']).default('scale')
});
export type ModelCapabilities = z.infer<typeof ModelCapabilitiesSchema>;

export const ModelDefaultsSchema = z.object({
  size: z.string().optional(),
  quality: z.string().optional(),
  count: z.number().int().min(1).max(4).optional(),
  negativePrompt: z.string().optional(),
  transparent: z.boolean().optional()
});

export const ModelPriceSchema = z.object({
  amount: z.string(),
  currency: z.string().min(3).max(8),
  unit: z.enum(['image', 'request'])
});

export const CatalogModelSchema = z.object({
  id: z.string().uuid(),
  alias: z.string(),
  channelId: z.string().uuid(),
  channelName: z.string(),
  protocol: ProtocolSchema,
  externalId: z.string(),
  capabilities: ModelCapabilitiesSchema,
  defaults: ModelDefaultsSchema,
  price: ModelPriceSchema.nullable(),
  dataTransferNote: z.string(),
  revisionId: z.string().uuid(),
  sort: z.number().int()
});
export type CatalogModel = z.infer<typeof CatalogModelSchema>;

export const CatalogResponseSchema = z.object({
  revision: z.string(),
  models: z.array(CatalogModelSchema)
});
export type CatalogResponse = z.infer<typeof CatalogResponseSchema>;
