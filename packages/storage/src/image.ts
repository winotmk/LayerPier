import sharp from 'sharp';
import type { FileVariants, ImageFormat } from '@aiw/contracts';

export const DEFAULT_MAX_BYTES = 20 * 1024 * 1024;
export const DEFAULT_MAX_PIXELS = 40_000_000;
export const PREVIEW_MAX = 1280;
export const THUMB_MAX = 384;

export class ImageError extends Error {
  constructor(message: string, readonly code: 'tooLarge' | 'badFormat' | 'badImage' | 'tooManyPixels') {
    super(message);
    this.name = 'ImageError';
  }
}

export interface ImageLimits {
  maxBytes: number;
  maxPixels: number;
}

export interface ProcessedImage {
  format: ImageFormat;
  mime: string;
  width: number;
  height: number;
  sha256: string;
  original: Buffer;
  work: Buffer;
  preview: Buffer;
  thumb: Buffer;
  variants: FileVariants;
}

const FORMAT_MIME: Record<ImageFormat, string> = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp' };

/** 校验真实格式、解码与尺寸，拒绝动画、多页、SVG 与损坏文件。 */
export async function processImage(
  input: Buffer,
  limits: ImageLimits = { maxBytes: DEFAULT_MAX_BYTES, maxPixels: DEFAULT_MAX_PIXELS }
): Promise<Omit<ProcessedImage, 'sha256' | 'variants'>> {
  if (input.byteLength > limits.maxBytes) {
    throw new ImageError(`文件超过上限 ${Math.round(limits.maxBytes / 1024 / 1024)} MiB`, 'tooLarge');
  }
  let meta: sharp.Metadata;
  try {
    meta = await sharp(input, { animated: true }).metadata();
  } catch {
    throw new ImageError('无法解码该文件，请上传 PNG、JPEG 或 WebP 图片', 'badImage');
  }
  const format = meta.format;
  if (format !== 'png' && format !== 'jpeg' && format !== 'webp') {
    throw new ImageError('仅支持 PNG、JPEG、WebP 图片', 'badFormat');
  }
  const animated = (meta as { isAnimated?: boolean }).isAnimated ?? false;
  if ((meta.pages ?? 1) > 1 || animated) {
    throw new ImageError('不支持动画或多页图片', 'badFormat');
  }
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;
  if (width <= 0 || height <= 0) throw new ImageError('图片尺寸无效', 'badImage');
  if (width * height > limits.maxPixels) {
    throw new ImageError(`图片像素超过上限 ${Math.round(limits.maxPixels / 1e6)} 百万`, 'tooManyPixels');
  }

  const oriented = sharp(input).rotate();
  const base = await oriented.toBuffer({ resolveWithObject: true });
  const outW = base.info.width;
  const outH = base.info.height;

  const encode = (img: sharp.Sharp) => {
    if (format === 'png') return img.png({ compressionLevel: 9 });
    if (format === 'jpeg') return img.jpeg({ quality: 92, mozjpeg: true });
    return img.webp({ quality: 92 });
  };

  // 工作图与预览均去元数据并按方向正确处理
  const work = await encode(sharp(base.data)).toBuffer();
  const preview = await encode(sharp(base.data).resize({ width: PREVIEW_MAX, height: PREVIEW_MAX, fit: 'inside', withoutEnlargement: true })).toBuffer();
  const thumb = await encode(sharp(base.data).resize({ width: THUMB_MAX, height: THUMB_MAX, fit: 'inside', withoutEnlargement: true })).toBuffer();

  return { format, mime: FORMAT_MIME[format], width: outW, height: outH, original: input, work, preview, thumb };
}

/** 供应商要求特定尺寸时的缩放或补边计划，必须明确展示，禁止静默裁剪。 */
export interface FitPlan {
  policy: 'scale' | 'pad';
  targetWidth: number;
  targetHeight: number;
  description: string;
}

export function planFit(srcWidth: number, srcHeight: number, target: { width: number; height: number }, policy: 'scale' | 'pad'): FitPlan {
  if (policy === 'scale') {
    const ratio = Math.min(target.width / srcWidth, target.height / srcHeight);
    const w = Math.round(srcWidth * ratio);
    const h = Math.round(srcHeight * ratio);
    return {
      policy,
      targetWidth: w,
      targetHeight: h,
      description: `等比缩放至 ${w}×${h}（不裁剪）`
    };
  }
  return {
    policy,
    targetWidth: target.width,
    targetHeight: target.height,
    description: `等比缩放后补边至 ${target.width}×${target.height}（不裁剪）`
  };
}

export async function applyFit(input: Buffer, plan: FitPlan, format: ImageFormat): Promise<Buffer> {
  const img = sharp(input).rotate();
  const resized = img.resize({ width: plan.targetWidth, height: plan.targetHeight, fit: plan.policy === 'pad' ? 'contain' : 'inside', background: { r: 0, g: 0, b: 0, alpha: 0 } });
  if (format === 'png') return resized.png().toBuffer();
  if (format === 'jpeg') return resized.jpeg({ quality: 92 }).toBuffer();
  return resized.webp({ quality: 92 }).toBuffer();
}

/** 只读取尺寸与格式，不重新编码。 */
export async function readImageSize(input: Buffer): Promise<{ width: number; height: number; format: ImageFormat }> {
  const meta = await sharp(input).metadata();
  const format = meta.format;
  if (format !== 'png' && format !== 'jpeg' && format !== 'webp') {
    throw new ImageError('仅支持 PNG、JPEG、WebP 图片', 'badFormat');
  }
  return { width: meta.width ?? 0, height: meta.height ?? 0, format };
}

export function extForFormat(format: ImageFormat): string {
  return format === 'jpeg' ? 'jpg' : format;
}

export function formatFromMime(mime: string): ImageFormat | null {
  if (mime === 'image/png') return 'png';
  if (mime === 'image/jpeg') return 'jpeg';
  if (mime === 'image/webp') return 'webp';
  return null;
}
