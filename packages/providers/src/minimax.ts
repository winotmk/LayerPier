import { assertAllowedUrl, MAX_DOWNLOAD_BYTES, outbound } from './http.js';
import { ProviderError, type AdapterDeps, type AdapterLimits, type ChannelConfig, type GenerateRequest, type GenerateResult, type ImageAdapter } from './types.js';

export const MINIMAX_H3_MODEL = 'MiniMax-H3-Image';
export const MINIMAX_H3_BASE_URL = 'https://api.minimax.cn/v1';
export const MINIMAX_H3_TIMEOUT_MS = 600_000;
const MODEL_IDS = [MINIMAX_H3_MODEL, 'MiniMax-H3-Image-Highspeed'];
const MAX_REQUEST_BYTES = 64 * 1024 * 1024;

const SIZES = [
  { id: '1024x1024', label: '1:1 · 1024×1024', width: 1024, height: 1024, ratio: '1:1' },
  { id: '1536x1024', label: '3:2 · 1536×1024', width: 1536, height: 1024, ratio: '3:2' },
  { id: '1024x1536', label: '2:3 · 1024×1536', width: 1024, height: 1536, ratio: '2:3' },
  { id: '2048x2048', label: '1:1 · 2048×2048', width: 2048, height: 2048, ratio: '1:1' },
  { id: 'auto', label: '自动比例 · 1K' }
];

interface MiniMaxImageError {
  code?: string | number;
  message?: string;
}

interface MiniMaxImageResponse {
  request_id?: string;
  output_format?: string;
  data?: Array<{ b64_json?: string; error?: MiniMaxImageError }>;
  error?: MiniMaxImageError;
  base_resp?: { status_code?: string | number; status_msg?: string };
}

function errorCode(error?: MiniMaxImageError): string | undefined {
  const code = String(error?.code ?? '');
  if (/^\d{4,5}$/.test(code)) return code;
  return typeof error?.message === 'string' ? error.message.match(/\((\d{4,5})\)\s*$/)?.[1] : undefined;
}

function retryAfterSeconds(value: string | null): number {
  if (!value) return 0;
  const seconds = /^\d+$/.test(value) ? Number(value) : Math.ceil((Date.parse(value) - Date.now()) / 1000);
  return Number.isSafeInteger(seconds) && seconds > 0 ? seconds : 0;
}

function requestError(status: number, headers: Headers, code?: string) {
  const rejected = { httpStatus: status, definitelyNotDispatched: true };
  if (code === '2056' || code === '2067') {
    return new ProviderError('quota', `MiniMax 套餐额度已用尽（${code}），请查看额度刷新时间`, rejected);
  }
  if (code === '2061' || code === '2068') {
    return new ProviderError('auth', `当前 MiniMax 套餐未开通该模型（${code}）`, rejected);
  }
  if (status === 401 || status === 403) return new ProviderError('auth', 'MiniMax 鉴权失败，请检查密钥与模型权限', rejected);
  if (status === 402 || code === '1008' || code === '2053') {
    return new ProviderError('quota', 'MiniMax 可用额度或余额不足，请查看账户用量', rejected);
  }
  if (status === 429 || code === '1002' || code === '2062') {
    const seconds = retryAfterSeconds(headers.get('retry-after'));
    const message = seconds
      ? `MiniMax 请求已限流，建议约 ${seconds} 秒后手动重试`
      : 'MiniMax 请求已限流，请查看套餐余量或稍后手动重试';
    return new ProviderError('rateLimited', message, { ...rejected, retryAfterMs: seconds ? seconds * 1000 : undefined });
  }
  if (code === '1026' || code === '1027') return new ProviderError('contentRejected', 'MiniMax 图片未通过内容检查', rejected);
  if (status === 400 || status === 422) return new ProviderError('invalidParams', 'MiniMax 拒绝了请求参数或参考图', rejected);
  return new ProviderError('unknown', `MiniMax 未能确认生成结果（HTTP ${status}）`, { httpStatus: status });
}

export class MiniMaxH3ImageAdapter implements ImageAdapter {
  readonly protocol = 'minimax-h3-image' as const;
  readonly adapterVersion = '1.0.0';

  constructor(private readonly deps: AdapterDeps) {}

  limits(): AdapterLimits {
    return {
      supportsTextToImage: true,
      supportsImageToImage: true,
      maxReferenceImages: 5,
      maxOutputs: 4,
      supportsSeed: false,
      supportsNegativePrompt: false,
      supportsTransparentBackground: false,
      allowedFormats: ['jpeg', 'png', 'webp'],
      sizeOptions: SIZES,
      qualityOptions: []
    };
  }

  private endpoint(cfg: ChannelConfig, editing: boolean) {
    const base = cfg.baseUrl.replace(/\/+$/, '');
    return `${base}/images/${editing ? 'edits' : 'generations'}`;
  }

  async checkConfig(cfg: ChannelConfig): Promise<{ ok: boolean; message: string }> {
    try {
      assertAllowedUrl(this.endpoint(cfg, false), this.deps.policy);
      return cfg.secret
        ? { ok: true, message: '地址和密钥已配置，模型权限可用试生成确认' }
        : { ok: false, message: '渠道未配置 MiniMax API 密钥' };
    } catch (error) {
      return { ok: false, message: (error as Error).message };
    }
  }

  async listModels(): Promise<string[]> {
    return [...MODEL_IDS];
  }

  async generate(cfg: ChannelConfig, req: GenerateRequest): Promise<GenerateResult> {
    if (!cfg.secret) throw new ProviderError('auth', '渠道未配置 MiniMax API 密钥', { definitelyNotDispatched: true });
    const prompt = req.params.prompt.trim();
    const size = req.params.size ?? 'auto';
    const editing = req.images.length > 0;
    if (!prompt || !MODEL_IDS.includes(req.externalModelId)) {
      throw new ProviderError('invalidParams', '请填写提示词并选择有效的 MiniMax H3 图像模型', { definitelyNotDispatched: true });
    }
    // 在做 Base64 编码前先限制原始图片总量，避免为超限请求分配大块内存。
    if (req.images.reduce((total, image) => total + image.data.length, 0) > MAX_REQUEST_BYTES * 0.75) {
      throw new ProviderError('invalidParams', '参考图总体积超过 MiniMax 请求上限，请缩小图片后重试', { definitelyNotDispatched: true });
    }
    const body = JSON.stringify({
      model: req.externalModelId,
      prompt,
      size,
      ...(size === 'auto' ? { area: '1K' } : {}),
      n: req.params.count ?? 1,
      output_format: 'jpeg',
      response_format: 'b64_json',
      ...(editing ? { images: req.images.map((image) => ({ image_url: `data:${image.mime};base64,${image.data.toString('base64')}` })) } : {})
    });
    if (Buffer.byteLength(body) > MAX_REQUEST_BYTES) {
      throw new ProviderError('invalidParams', '参考图总体积超过 MiniMax 请求上限，请缩小图片后重试', { definitelyNotDispatched: true });
    }

    const endpoint = this.endpoint(cfg, editing);
    assertAllowedUrl(endpoint, this.deps.policy);
    const response = await outbound({
      url: endpoint,
      init: { method: 'POST', headers: { authorization: `Bearer ${cfg.secret}`, 'content-type': 'application/json' }, body },
      policy: this.deps.policy,
      timeoutMs: req.timeoutMs,
      signal: req.signal,
      fetchImpl: this.deps.fetchImpl
    }).catch((error: unknown) => {
      if (error instanceof ProviderError && error.retryable) {
        throw new ProviderError('unknown', 'MiniMax 连接中断，生成状态需要核对');
      }
      throw error;
    });

    let result: MiniMaxImageResponse | null;
    try {
      result = JSON.parse(response.body.toString('utf8')) as MiniMaxImageResponse | null;
    } catch {
      if (response.status >= 400) throw requestError(response.status, response.headers);
      throw new ProviderError('unknown', '无法读取 MiniMax 生成结果');
    }
    const baseErrorCode = result?.base_resp?.status_code;
    if (response.status >= 400 || result?.error || (baseErrorCode !== undefined && String(baseErrorCode) !== '0')) {
      const code = errorCode(result?.error) ?? errorCode({ code: baseErrorCode, message: result?.base_resp?.status_msg });
      throw requestError(response.status, response.headers, code);
    }

    const mime = result?.output_format === 'png' ? 'image/png' : result?.output_format === 'webp' ? 'image/webp' : 'image/jpeg';
    const images: GenerateResult['images'] = [];
    const warnings: string[] = [];
    const items = Array.isArray(result?.data) ? result.data : [];
    for (const [index, item] of items.entries()) {
      if (item?.error || typeof item?.b64_json !== 'string') {
        warnings.push(`MiniMax 第 ${index + 1} 张图片未返回有效结果`);
        continue;
      }
      const data = Buffer.from(item.b64_json, 'base64');
      if (!data.length || data.length > MAX_DOWNLOAD_BYTES) {
        warnings.push(`MiniMax 第 ${index + 1} 张图片为空或超过存储上限`);
        continue;
      }
      images.push({ data, mime });
    }
    if (!images.length) {
      const firstError = errorCode(items.find((item) => item?.error)?.error);
      if (firstError) throw requestError(response.status, response.headers, firstError);
      throw new ProviderError('noImage', 'MiniMax 未返回可保存的图片');
    }
    return {
      images,
      upstreamId: result?.request_id ?? response.headers.get('x-request-id'),
      usage: { images: images.length, reportedAmount: null, currency: null },
      warnings
    };
  }
}
