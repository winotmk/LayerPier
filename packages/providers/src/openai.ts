import type { AdapterLimits, ChannelConfig, GenerateRequest, GenerateResult, ImageAdapter, AdapterDeps } from './types.js';
import { ProviderError } from './types.js';
import { assertAllowedUrl, mapHttpError, outbound } from './http.js';

const SIZE_OPTIONS = [
  { id: '1024x1024', label: '1:1 · 1024×1024', width: 1024, height: 1024, ratio: '1:1' },
  { id: '1536x1024', label: '3:2 · 1536×1024', width: 1536, height: 1024, ratio: '3:2' },
  { id: '1024x1536', label: '2:3 · 1024×1536', width: 1024, height: 1536, ratio: '2:3' }
];

/**
 * OpenAI Images 兼容协议。
 * 基址约定包含 API 版本前缀；无参考图走 images/generations，有参考图走 images/edits。
 */
export class OpenAIImagesAdapter implements ImageAdapter {
  readonly protocol = 'openai-images' as const;
  readonly adapterVersion = '1.0.0';

  constructor(private readonly deps: AdapterDeps) {}

  limits(): AdapterLimits {
    return {
      supportsTextToImage: true,
      supportsImageToImage: true,
      maxReferenceImages: 4,
      maxOutputs: 4,
      supportsSeed: false,
      supportsNegativePrompt: false,
      supportsTransparentBackground: true,
      allowedFormats: ['png', 'jpeg', 'webp'],
      sizeOptions: SIZE_OPTIONS,
      qualityOptions: [
        { id: 'low', label: '低' },
        { id: 'medium', label: '中' },
        { id: 'high', label: '高' }
      ]
    };
  }

  private base(cfg: ChannelConfig): string {
    return cfg.baseUrl.replace(/\/+$/, '');
  }

  private headers(cfg: ChannelConfig): Record<string, string> {
    if (!cfg.secret) throw new ProviderError('auth', '渠道未配置密钥');
    return { authorization: `Bearer ${cfg.secret}` };
  }

  async checkConfig(cfg: ChannelConfig, signal: AbortSignal): Promise<{ ok: boolean; message: string }> {
    try {
      const res = await outbound({
        url: `${this.base(cfg)}/models`,
        init: { method: 'GET', headers: this.headers(cfg) },
        policy: this.deps.policy,
        timeoutMs: Math.min(cfg.timeoutMs, 20000),
        signal,
        fetchImpl: this.deps.fetchImpl
      });
      if (res.status >= 400) {
        const err = mapHttpError(res.status, res.headers, res.body.toString('utf8'));
        return { ok: false, message: err.message };
      }
      return { ok: true, message: '鉴权与地址可用' };
    } catch (e) {
      return { ok: false, message: (e as Error).message };
    }
  }

  async listModels(cfg: ChannelConfig, signal: AbortSignal): Promise<string[]> {
    const res = await outbound({
      url: `${this.base(cfg)}/models`,
      init: { method: 'GET', headers: this.headers(cfg) },
      policy: this.deps.policy,
      timeoutMs: Math.min(cfg.timeoutMs, 20000),
      signal,
      fetchImpl: this.deps.fetchImpl
    });
    if (res.status >= 400) throw mapHttpError(res.status, res.headers, res.body.toString('utf8'));
    const json = JSON.parse(res.body.toString('utf8')) as { data?: Array<{ id: string }> };
    return (json.data ?? []).map((m) => m.id);
  }

  async generate(cfg: ChannelConfig, req: GenerateRequest): Promise<GenerateResult> {
    const caps = req.capabilities;
    const hasImages = req.images.length > 0;
    if (hasImages && !caps.imageToImage) throw new ProviderError('invalidParams', '该模型配置不支持参考图');
    if (!hasImages && !caps.textToImage) throw new ProviderError('invalidParams', '该模型配置不支持文生图');

    const count = Math.min(req.params.count ?? 1, caps.maxOutputs);
    const body = new FormData();
    body.set('model', req.externalModelId);
    body.set('prompt', req.params.prompt);
    body.set('n', String(count));
    body.set('response_format', 'b64_json');
    if (req.params.size) body.set('size', req.params.size);
    if (req.params.quality) body.set('quality', req.params.quality);
    if (req.params.transparent) body.set('background', 'transparent');

    let url: string;
    const init: RequestInit = { method: 'POST', headers: this.headers(cfg) };
    if (hasImages) {
      url = `${this.base(cfg)}/images/edits`;
      // 按槽位顺序组织多张参考图，顺序与实际发给模型一致
      req.images.forEach((img, i) => {
        const ext = img.mime === 'image/jpeg' ? 'jpg' : img.mime.split('/')[1];
        body.append('image[]', new Blob([new Uint8Array(img.data)], { type: img.mime }), `input-${i}.${ext}`);
      });
      init.body = body;
    } else {
      url = `${this.base(cfg)}/images/generations`;
      init.headers = { ...this.headers(cfg), 'content-type': 'application/json' };
      init.body = JSON.stringify({
        model: req.externalModelId,
        prompt: req.params.prompt,
        n: count,
        response_format: 'b64_json',
        ...(req.params.size ? { size: req.params.size } : {}),
        ...(req.params.quality ? { quality: req.params.quality } : {}),
        ...(req.params.transparent ? { background: 'transparent' } : {})
      });
    }

    const res = await outbound({
      url,
      init,
      policy: this.deps.policy,
      timeoutMs: req.timeoutMs,
      signal: req.signal,
      fetchImpl: this.deps.fetchImpl
    });
    if (res.status >= 400) throw mapHttpError(res.status, res.headers, res.body.toString('utf8'));

    const json = JSON.parse(res.body.toString('utf8')) as {
      data?: Array<{ b64_json?: string; url?: string; revised_prompt?: string }>;
      usage?: { input_tokens?: number; output_tokens?: number };
      error?: { message?: string; code?: string };
    };
    if (json.error) throw new ProviderError('upstreamError', json.error.message ?? '上游返回错误');
    const items = json.data ?? [];
    if (items.length === 0) throw new ProviderError('noImage', '上游未返回图片');

    const warnings: string[] = [];
    const images = [];
    for (const item of items) {
      if (item.b64_json) {
        images.push({ data: Buffer.from(item.b64_json, 'base64'), mime: 'image/png' });
      } else if (item.url) {
        // 协议支持短期 URL 时立即拉取，来源、体积与时长受限
        const target = assertAllowedUrl(item.url, this.deps.policy);
        const dl = await outbound({
          url: target.toString(),
          init: { method: 'GET' },
          policy: this.deps.policy,
          timeoutMs: 30000,
          signal: req.signal,
          fetchImpl: this.deps.fetchImpl
        });
        if (dl.status >= 400) throw mapHttpError(dl.status, dl.headers, dl.body.toString('utf8'));
        images.push({ data: dl.body, mime: dl.headers.get('content-type') ?? 'image/png' });
        warnings.push('结果通过短期链接下载');
      } else {
        warnings.push('上游返回了无法识别的图片项');
      }
    }
    if (images.length === 0) throw new ProviderError('noImage', '上游未返回有效图片');

    return {
      images,
      upstreamId: res.headers.get('x-request-id'),
      usage: { images: images.length, reportedAmount: null, currency: null },
      warnings
    };
  }
}
