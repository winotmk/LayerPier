import type { AdapterLimits, ChannelConfig, GenerateRequest, GenerateResult, ImageAdapter, AdapterDeps } from './types.js';
import { ProviderError } from './types.js';
import { mapHttpError, outbound } from './http.js';

const SIZE_OPTIONS = [
  { id: '512x512', label: '1:1 · 512×512', width: 512, height: 512, ratio: '1:1' },
  { id: '1024x1024', label: '1:1 · 1024×1024', width: 1024, height: 1024, ratio: '1:1' },
  { id: '1536x1024', label: '3:2 · 1536×1024', width: 1536, height: 1024, ratio: '3:2' },
  { id: '1024x1536', label: '2:3 · 1024×1536', width: 1024, height: 1536, ratio: '2:3' }
];

/**
 * Mock 协议：仅开发与自动化测试。固定样图、可配置延迟、错误与部分返回，
 * 由独立的模拟上游服务提供，便于统计调用次数。
 */
export class MockAdapter implements ImageAdapter {
  readonly protocol = 'mock' as const;
  readonly adapterVersion = '1.0.0';

  constructor(private readonly deps: AdapterDeps) {}

  limits(): AdapterLimits {
    return {
      supportsTextToImage: true,
      supportsImageToImage: true,
      maxReferenceImages: 4,
      maxOutputs: 4,
      supportsSeed: true,
      supportsNegativePrompt: true,
      supportsTransparentBackground: true,
      allowedFormats: ['png', 'jpeg', 'webp'],
      sizeOptions: SIZE_OPTIONS,
      qualityOptions: [
        { id: 'standard', label: '标准' },
        { id: 'hd', label: '高清' }
      ]
    };
  }

  private base(cfg: ChannelConfig): string {
    return cfg.baseUrl.replace(/\/+$/, '');
  }

  async checkConfig(cfg: ChannelConfig, signal: AbortSignal): Promise<{ ok: boolean; message: string }> {
    try {
      const res = await outbound({
        url: `${this.base(cfg)}/health`,
        init: { method: 'GET', headers: { authorization: `Bearer ${cfg.secret ?? 'mock'}` } },
        policy: this.deps.policy,
        timeoutMs: Math.min(cfg.timeoutMs, 15000),
        signal,
        allowHttp: true,
        fetchImpl: this.deps.fetchImpl
      });
      if (res.status >= 400) return { ok: false, message: `模拟上游返回 ${res.status}` };
      return { ok: true, message: '模拟上游可用' };
    } catch (e) {
      return { ok: false, message: (e as Error).message };
    }
  }

  async listModels(cfg: ChannelConfig, signal: AbortSignal): Promise<string[]> {
    const res = await outbound({
      url: `${this.base(cfg)}/models`,
      init: { method: 'GET', headers: { authorization: `Bearer ${cfg.secret ?? 'mock'}` } },
      policy: this.deps.policy,
      timeoutMs: Math.min(cfg.timeoutMs, 15000),
      signal,
      allowHttp: true,
      fetchImpl: this.deps.fetchImpl
    });
    if (res.status >= 400) throw mapHttpError(res.status, res.headers, res.body.toString('utf8'));
    const json = JSON.parse(res.body.toString('utf8')) as { models?: string[] };
    return json.models ?? [];
  }

  async generate(cfg: ChannelConfig, req: GenerateRequest): Promise<GenerateResult> {
    const payload = {
      jobId: req.jobId,
      idempotencyKey: req.idempotencyKey,
      model: req.externalModelId,
      prompt: req.params.prompt,
      negativePrompt: req.params.negativePrompt ?? null,
      size: req.params.size ?? null,
      quality: req.params.quality ?? null,
      count: req.params.count ?? 1,
      seed: req.params.seed ?? null,
      transparent: req.params.transparent ?? false,
      images: req.images.map((i) => ({ mime: i.mime, b64: i.data.toString('base64') }))
    };
    const res = await outbound({
      url: `${this.base(cfg)}/generate`,
      init: {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.secret ?? 'mock'}` },
        body: JSON.stringify(payload)
      },
      policy: this.deps.policy,
      timeoutMs: req.timeoutMs,
      signal: req.signal,
      allowHttp: true,
      fetchImpl: this.deps.fetchImpl
    });
    if (res.status >= 400) throw mapHttpError(res.status, res.headers, res.body.toString('utf8'));
    const json = JSON.parse(res.body.toString('utf8')) as {
      images?: Array<{ b64: string; mime: string }>;
      upstreamId?: string;
      usage?: { images?: number; amount?: string | null; currency?: string | null };
      warnings?: string[];
      error?: { category?: string; message?: string };
    };
    if (json.error) {
      const cat = json.error.category;
      if (cat === 'contentRejected') throw new ProviderError('contentRejected', json.error.message ?? '内容被拦截');
      if (cat === 'noImage') throw new ProviderError('noImage', json.error.message ?? '上游未返回图片');
      if (cat === 'rateLimited') throw new ProviderError('rateLimited', json.error.message ?? '限流', { retryable: true, definitelyNotDispatched: true });
      if (cat === 'timeout') throw new ProviderError('timeout', json.error.message ?? '超时');
      throw new ProviderError('upstreamError', json.error.message ?? '上游错误');
    }
    const images = (json.images ?? []).map((i) => ({ data: Buffer.from(i.b64, 'base64'), mime: i.mime }));
    if (images.length === 0) throw new ProviderError('noImage', '上游未返回图片');
    return {
      images,
      upstreamId: json.upstreamId ?? null,
      usage: { images: json.usage?.images ?? images.length, reportedAmount: json.usage?.amount ?? null, currency: json.usage?.currency ?? null },
      warnings: json.warnings ?? []
    };
  }
}
