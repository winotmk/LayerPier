import { describe, expect, it, vi } from 'vitest';
import { MINIMAX_H3_BASE_URL, MINIMAX_H3_MODEL, MiniMaxH3ImageAdapter } from './minimax.js';
import type { ChannelConfig, GenerateRequest } from './types.js';

const channel: ChannelConfig = {
  id: 'channel',
  name: 'MiniMax fixture',
  protocol: 'minimax-h3-image',
  baseUrl: MINIMAX_H3_BASE_URL,
  secret: 'fixture-token',
  timeoutMs: 600_000
};

function request(patch: Partial<GenerateRequest> = {}): GenerateRequest {
  return {
    jobId: 'fixture-job',
    idempotencyKey: 'fixture-job:1',
    externalModelId: MINIMAX_H3_MODEL,
    capabilities: {
      textToImage: true, imageToImage: true, maxReferenceImages: 5, maxOutputs: 4,
      allowedFormats: ['png', 'jpeg', 'webp'], sizes: [{ id: '1024x1024', label: '1K' }], quality: [],
      supportsSeed: false, supportsNegativePrompt: false, supportsTransparentBackground: false,
      requiresExactSize: false, fitPolicy: 'pad'
    },
    params: { prompt: ' 一只蓝色纸船 ', count: 1 },
    images: [],
    timeoutMs: 60_000,
    signal: new AbortController().signal,
    ...patch
  };
}

function adapter(fetchImpl: typeof fetch) {
  return new MiniMaxH3ImageAdapter({ fetchImpl, policy: { allowedHosts: ['api.minimax.cn'] } });
}

describe('MiniMax H3 Image', () => {
  const decoded = Buffer.from('fixture result');

  it('uses the text-to-image endpoint with Base64 output and a 1K default', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({
      request_id: 'trace-text', output_format: 'jpeg', data: [{ b64_json: decoded.toString('base64') }]
    }));
    const result = await adapter(fetchImpl).generate(channel, request());
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toBe(MINIMAX_H3_BASE_URL + '/images/generations');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture-token');
    expect(JSON.parse(String(init?.body))).toEqual({
      model: MINIMAX_H3_MODEL, prompt: '一只蓝色纸船', n: 1, size: 'auto', area: '1K',
      response_format: 'b64_json', output_format: 'jpeg'
    });
    expect(result).toMatchObject({ upstreamId: 'trace-text', images: [{ data: decoded, mime: 'image/jpeg' }] });
  });

  it('sends references in canvas order and keeps the successful result of a partial edit', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({
      request_id: 'trace-edit', output_format: 'webp',
      data: [{ error: { code: '1027' } }, { b64_json: decoded.toString('base64') }]
    }));
    const images = [{ data: Buffer.from('first'), mime: 'image/png' }, { data: Buffer.from('second'), mime: 'image/jpeg' }];
    const result = await adapter(fetchImpl).generate(channel, request({ images, params: { prompt: '编辑参考图', count: 2, size: '1024x1024' } }));
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toBe(MINIMAX_H3_BASE_URL + '/images/edits');
    const body = JSON.parse(String(init?.body));
    expect(body.images).toEqual(images.map((image) => ({ image_url: 'data:' + image.mime + ';base64,' + image.data.toString('base64') })));
    expect(body.area).toBeUndefined();
    expect(result.images).toEqual([{ data: decoded, mime: 'image/webp' }]);
    expect(result.warnings).toHaveLength(1);
  });

  it('avoids retrying an ambiguous disconnect and reports quota errors without upstream text', async () => {
    const disconnected = adapter(async () => { throw new TypeError('connection interrupted'); });
    await expect(disconnected.generate(channel, request())).rejects.toMatchObject({ category: 'unknown', retryable: false });
    const capped = adapter(async () => Response.json({ error: { message: 'private error details' } }, { status: 402 }));
    await expect(capped.generate(channel, request())).rejects.toMatchObject({ category: 'quota', retryable: false, definitelyNotDispatched: true });
  });

  it.each([
    { error: { message: 'private plan details (2056)' } },
    { error: { code: '2067' } },
    { base_resp: { status_code: 2056 } }
  ])('distinguishes plan exhaustion from temporary limits on HTTP 429', async (body) => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json(body, { status: 429 }));
    await expect(adapter(fetchImpl).generate(channel, request())).rejects.toMatchObject({
      category: 'quota', message: expect.stringContaining('套餐额度已用尽'), retryable: false
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('reports the provider retry delay for a temporary rate limit without resubmitting', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({
      error: { code: '1002' }
    }, { status: 429, headers: { 'retry-after': '35' } }));
    await expect(adapter(fetchImpl).generate(channel, request())).rejects.toMatchObject({
      category: 'rateLimited', message: expect.stringContaining('35 秒'), retryAfterMs: 35000, retryable: false
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
