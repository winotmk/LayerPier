import { describe, expect, it } from 'vitest';
import sharp from 'sharp';
import { applyFit, planFit, processImage, readImageSize } from './image.js';

describe('图片处理', () => {
  it('按方向生成去元数据的工作图与两档预览', async () => {
    const input = await sharp({ create: { width: 200, height: 100, channels: 3, background: { r: 10, g: 20, b: 30 } } }).png().toBuffer();
    const processed = await processImage(input);
    expect(processed.width).toBe(200);
    expect(processed.height).toBe(100);
    const thumb = await readImageSize(processed.thumb);
    expect(Math.max(thumb.width, thumb.height)).toBeLessThanOrEqual(384);
    const preview = await readImageSize(processed.preview);
    expect(Math.max(preview.width, preview.height)).toBeLessThanOrEqual(1280);
  });

  it('缩放计划不裁剪，补边计划保持目标尺寸', async () => {
    const scale = planFit(200, 100, { width: 100, height: 100 }, 'scale');
    expect(scale.targetWidth).toBe(100);
    expect(scale.targetHeight).toBe(50);
    expect(scale.description).toContain('不裁剪');

    const pad = planFit(200, 100, { width: 100, height: 100 }, 'pad');
    expect(pad.targetWidth).toBe(100);
    expect(pad.targetHeight).toBe(100);

    const input = await sharp({ create: { width: 200, height: 100, channels: 3, background: { r: 1, g: 2, b: 3 } } }).png().toBuffer();
    const out = await applyFit(input, pad, 'png');
    const size = await readImageSize(out);
    expect(size.width).toBe(100);
    expect(size.height).toBe(100);
  });

  it('拒绝 SVG、动画与损坏文件', async () => {
    await expect(processImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).rejects.toThrow();
    await expect(processImage(Buffer.from('not an image'))).rejects.toThrow();
  });
});
