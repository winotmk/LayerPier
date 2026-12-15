import { describe, expect, it, vi } from 'vitest';
import { AIHUBMIX_GEMINI_BASE_URL, NANO_BANANA_3 } from '@aiw/contracts';
import { GeminiAdapter } from './gemini.js';
import type { ChannelConfig } from './types.js';

const channel: ChannelConfig = {
  id: 'fixture', name: 'AiHubMix', protocol: 'gemini', baseUrl: AIHUBMIX_GEMINI_BASE_URL + '/',
  secret: 'fixture-token', timeoutMs: 20000
};
const signal = new AbortController().signal;
const policy = { allowedHosts: ['aihubmix.com', 'generativelanguage.googleapis.com'] };

describe('Gemini image generation', () => {
  it('uses the public AiHubMix catalog without sending credentials to it', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ data: [{ id: 'other' }, { id: NANO_BANANA_3 }] }));
    const adapter = new GeminiAdapter({ policy, fetchImpl });
    expect(await adapter.listModels(channel, signal)).toEqual([NANO_BANANA_3]);
    expect(String(fetchImpl.mock.calls[0]![0])).toBe('https://aihubmix.com/v1/models');
    expect(fetchImpl.mock.calls[0]![1]?.headers).toEqual({});
    expect((await adapter.checkConfig(channel, signal)).ok).toBe(true);
    expect((await adapter.checkConfig({ ...channel, secret: null }, signal)).ok).toBe(false);
  });

  it('keeps the original Google model-list format for direct Gemini', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ models: [{ name: 'models/gemini-fixture' }] }));
    const adapter = new GeminiAdapter({ policy, fetchImpl });
    const baseUrl = 'https://generativelanguage.googleapis.com/v1beta';
    expect(await adapter.listModels({ ...channel, baseUrl }, signal)).toEqual(['gemini-fixture']);
    expect(String(fetchImpl.mock.calls[0]![0])).toBe(baseUrl + '/models');
    expect(fetchImpl.mock.calls[0]![1]?.headers).toEqual({ 'x-goog-api-key': channel.secret });
  });

  it('sends ordered references and resolution to the native endpoint and skips thought images', async () => {
    const inline = (text: string) => ({ inlineData: { mimeType: 'image/jpeg', data: Buffer.from(text).toString('base64') } });
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({
      candidates: [{ content: { parts: [{ thought: true, ...inline('draft') }, inline('final')] } }]
    }));
    const adapter = new GeminiAdapter({ policy, fetchImpl });
    const limits = adapter.limits();
    expect(limits.maxReferenceImages).toBe(5);
    const images = ['first', 'second', 'third', 'fourth', 'fifth'];
    const result = await adapter.generate(channel, {
      jobId: 'test', idempotencyKey: 'test', externalModelId: NANO_BANANA_3, signal, timeoutMs: 10000,
      capabilities: {
        textToImage: true, imageToImage: true, maxReferenceImages: 5, maxOutputs: 1,
        allowedFormats: limits.allowedFormats, sizes: limits.sizeOptions, quality: limits.qualityOptions,
        supportsSeed: false, supportsNegativePrompt: false, supportsTransparentBackground: false,
        requiresExactSize: false, fitPolicy: 'scale'
      },
      params: { prompt: '改色', size: '3:2', quality: '1K', count: 1 },
      images: images.map((text) => ({ data: Buffer.from(text), mime: 'image/jpeg' }))
    });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toBe('https://aihubmix.com/gemini/v1beta/models/gemini-nano-banana-3:generateContent');
    expect(init?.headers).toMatchObject({ 'x-goog-api-key': channel.secret });
    const body = JSON.parse(String(init?.body));
    expect(body.generationConfig.imageConfig).toEqual({ aspectRatio: '3:2', imageSize: '1K' });
    expect(body.contents[0].parts).toEqual([{ text: '改色' }, ...images.map(inline)]);
    expect(result.images).toEqual([{ data: Buffer.from('final'), mime: 'image/jpeg' }]);
  });
});
