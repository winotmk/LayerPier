import { z } from 'zod';

export const ImageFormatSchema = z.enum(['png', 'jpeg', 'webp']);
export type ImageFormat = z.infer<typeof ImageFormatSchema>;

export const FileVariantsSchema = z.object({
  work: z.object({ key: z.string(), width: z.number().int(), height: z.number().int() }),
  preview: z.object({ key: z.string(), width: z.number().int(), height: z.number().int() }),
  thumb: z.object({ key: z.string(), width: z.number().int(), height: z.number().int() })
});
export type FileVariants = z.infer<typeof FileVariantsSchema>;

export const FileSchema = z.object({
  id: z.string().uuid(),
  projectId: z.string().uuid(),
  sha256: z.string(),
  mime: z.string(),
  bytes: z.number().int(),
  width: z.number().int(),
  height: z.number().int(),
  variants: FileVariantsSchema,
  state: z.enum(['staged', 'ready', 'orphaned']),
  createdAt: z.string()
});
export type FileDTO = z.infer<typeof FileSchema>;

export const FileVariantQuerySchema = z.enum(['thumb', 'preview', 'original', 'work']);
