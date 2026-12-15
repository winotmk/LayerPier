import { AIHUBMIX_GEMINI_BASE_URL, MAX_REFERENCE_IMAGES_PER_NODE } from '@aiw/contracts';
import type { AdapterLimits, ChannelConfig, GenerateRequest, GenerateResult, ImageAdapter, AdapterDeps } from './types.js';
import { ProviderError } from './types.js';
import { mapHttpError, outbound } from './http.js';

const SIZE_OPTIONS = [
  { id: '1:1', label: '1:1 方形', ratio: '1:1', width: 1024, height: 1024 },
  { id: '3:2', label: '3:2 横版', ratio: '3:2', width: 1536, height: 1024 },
  { id: '2:3', label: '2:3 竖版', ratio: '2:3', width: 1024, height: 1536 },
  ...['4:3', '3:4', '16:9', '9:16', '21:9'].map((ratio) => ({ id: ratio, label: ratio, ratio }))
];

/**
 * Google Gemini 原生协议：以模型 ID 调 generateContent，
 * 按顺序组织文字与图片 parts，遍历候选中的图片 part。
 */
export class GeminiAdapter implements ImageAdapter {
  readonly protocol = 'gemini' as const;
  readonly adapterVersion = '1.1.0';

  constructor(private readonly deps: AdapterDeps) {}

  limits(): AdapterLimits {
    return {
      supportsTextToImage: true,
      supportsImageToImage: true,
      maxReferenceImages: MAX_REFERENCE_IMAGES_PER_NODE,
      maxOutputs: 1,
      supportsSeed: false,
      supportsNegativePrompt: false,
      supportsTransparentBackground: false,
      allowedFormats: ['png', 'jpeg', 'webp'],
      sizeOptions: SIZE_OPTIONS,
      qualityOptions: ['1K', '2K', '4K'].map((id) => ({ id, label: id }))
    };
  }

  private base(cfg: ChannelConfig): string {
    return cfg.baseUrl.replace(/\/+$/, '');
  }

  async checkConfig(cfg: ChannelConfig, signal: AbortSignal): Promise<{ ok: boolean; message: string }> {
    try {
      if (!cfg.secret) return { ok: false, message: '渠道未配置密钥' };
      const models = await this.listModels(cfg, signal);
      if (!models.length) return { ok: false, message: '未读到可用模型，请检查 API 基础地址' };
      return { ok: true, message: this.base(cfg) === AIHUBMIX_GEMINI_BASE_URL
        ? '已读取 AiHubMix 模型目录。密钥权限以实际生图为准。' : '鉴权与地址可用' };
    } catch (e) {
      return { ok: false, message: (e as Error).message };
    }
  }

  async listModels(cfg: ChannelConfig, signal: AbortSignal): Promise<string[]> {
    // AiHubMix 的原生 Gemini 路径只用于推理，公开模型清单走 OpenAI 格式。
    const hub = this.base(cfg) === AIHUBMIX_GEMINI_BASE_URL;
    const res = await outbound({
      url: hub ? 'https://aihubmix.com/v1/models' : `${this.base(cfg)}/models`,
      init: { method: 'GET', headers: !hub && cfg.secret ? { 'x-goog-api-key': cfg.secret } : {} },
      policy: this.deps.policy,
      timeoutMs: Math.min(cfg.timeoutMs, 20000),
      signal,
      fetchImpl: this.deps.fetchImpl
    });
    if (res.status >= 400) throw mapHttpError(res.status, res.headers, res.body.toString('utf8'));
    const json = JSON.parse(res.body.toString('utf8')) as { models?: Array<{ name: string }>; data?: Array<{ id: string }> };
    if (hub) return (json.data ?? []).map((m) => m.id).filter((id) => id.startsWith('gemini-'));
    return (json.models ?? []).map((m) => m.name.replace(/^models\//, ''));
  }

  async generate(cfg: ChannelConfig, req: GenerateRequest): Promise<GenerateResult> {
    if (!cfg.secret) throw new ProviderError('auth', '渠道未配置密钥');
    const parts: Array<Record<string, unknown>> = [{ text: req.params.prompt }];
    for (const img of req.images) {
      parts.push({ inlineData: { mimeType: img.mime, data: img.data.toString('base64') } });
    }

    const imageConfig: Record<string, unknown> = {};
    if (req.params.size) imageConfig.aspectRatio = req.params.size;
    if (req.params.quality) imageConfig.imageSize = req.params.quality;

    const body = {
      contents: [{ role: 'user', parts }],
      generationConfig: {
        responseModalities: ['IMAGE'],
        ...(Object.keys(imageConfig).length ? { imageConfig } : {})
      }
    };

    const res = await outbound({
      url: `${this.base(cfg)}/models/${encodeURIComponent(req.externalModelId)}:generateContent`,
      init: {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': cfg.secret },
        body: JSON.stringify(body)
      },
      policy: this.deps.policy,
      timeoutMs: req.timeoutMs,
      signal: req.signal,
      fetchImpl: this.deps.fetchImpl
    });
    if (res.status >= 400) throw mapHttpError(res.status, res.headers, res.body.toString('utf8'));

    const json = JSON.parse(res.body.toString('utf8')) as {
      candidates?: Array<{
        finishReason?: string;
        content?: { parts?: Array<{ thought?: boolean; inlineData?: { mimeType?: string; data?: string }; text?: string }> };
      }>;
      promptFeedback?: { blockReason?: string };
      usageMetadata?: { candidatesTokenCount?: number };
    };

    if (json.promptFeedback?.blockReason) {
      throw new ProviderError('contentRejected', `内容被拦截：${json.promptFeedback.blockReason}`);
    }

    const images = [];
    const warnings: string[] = [];
    let textOnly = false;
    for (const cand of json.candidates ?? []) {
      if (cand.finishReason && ['SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST'].includes(cand.finishReason)) {
        throw new ProviderError('contentRejected', `内容被拦截：${cand.finishReason}`);
      }
      for (const part of cand.content?.parts ?? []) {
        if (part.thought) continue;
        if (part.inlineData?.data) {
          images.push({ data: Buffer.from(part.inlineData.data, 'base64'), mime: part.inlineData.mimeType ?? 'image/png' });
        } else if (part.text) {
          textOnly = true;
        }
      }
    }
    if (images.length === 0) {
      throw new ProviderError('noImage', textOnly ? '上游只返回了文字，没有图片' : '上游未返回图片');
    }
    if (textOnly) warnings.push('上游同时返回了文字说明');

    return {
      images,
      upstreamId: res.headers.get('x-request-id'),
      usage: { images: images.length, reportedAmount: null, currency: null },
      warnings
    };
  }
}
