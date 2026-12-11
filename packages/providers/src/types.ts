import type { GenerateParams, ImageFormat, ModelCapabilities, Protocol, QualityOption, SizeOption } from '@aiw/contracts';

export type ProviderErrorCategory =
  | 'auth'
  | 'invalidParams'
  | 'contentRejected'
  | 'rateLimited'
  | 'quota'
  | 'timeout'
  | 'upstreamError'
  | 'noImage'
  | 'unknown';

/** 供应商错误统一映射。definitelyNotDispatched 决定能否安全重试而不重复付费。 */
export class ProviderError extends Error {
  constructor(
    readonly category: ProviderErrorCategory,
    message: string,
    readonly opts: {
      retryable?: boolean;
      definitelyNotDispatched?: boolean;
      retryAfterMs?: number;
      httpStatus?: number;
    } = {}
  ) {
    super(message);
    this.name = 'ProviderError';
  }
  get retryable(): boolean {
    return this.opts.retryable ?? false;
  }
  get definitelyNotDispatched(): boolean {
    return this.opts.definitelyNotDispatched ?? false;
  }
  get retryAfterMs(): number | undefined {
    return this.opts.retryAfterMs;
  }
}

export interface ProviderImage {
  data: Buffer;
  mime: string;
}

export interface GenerateRequest {
  jobId: string;
  idempotencyKey: string;
  externalModelId: string;
  capabilities: ModelCapabilities;
  params: GenerateParams;
  /** 按槽位顺序排列的参考图，顺序与实际发给供应商一致。 */
  images: ProviderImage[];
  timeoutMs: number;
  signal: AbortSignal;
}

export interface GenerateResult {
  images: ProviderImage[];
  upstreamId: string | null;
  usage: { images: number; reportedAmount: string | null; currency: string | null };
  warnings: string[];
}

export interface ChannelConfig {
  id: string;
  name: string;
  protocol: Protocol;
  baseUrl: string;
  secret: string | null;
  timeoutMs: number;
}

export interface AdapterLimits {
  supportsTextToImage: boolean;
  supportsImageToImage: boolean;
  maxReferenceImages: number;
  maxOutputs: number;
  supportsSeed: boolean;
  supportsNegativePrompt: boolean;
  supportsTransparentBackground: boolean;
  allowedFormats: ImageFormat[];
  sizeOptions: SizeOption[];
  qualityOptions: QualityOption[];
}

/** 适配器统一职责：声明支持字段、验证配置、列模型、试生成、规范化输入、提交、解析、错误映射与用量采集。 */
export interface ImageAdapter {
  readonly protocol: Protocol;
  readonly adapterVersion: string;
  limits(): AdapterLimits;
  /** 不计费配置检查：验证地址与鉴权配置。 */
  checkConfig(cfg: ChannelConfig, signal: AbortSignal): Promise<{ ok: boolean; message: string }>;
  /** 协议支持时读取候选模型列表。 */
  listModels(cfg: ChannelConfig, signal: AbortSignal): Promise<string[]>;
  generate(cfg: ChannelConfig, req: GenerateRequest): Promise<GenerateResult>;
}

export interface OutboundPolicy {
  allowedHosts: string[];
  /** 仅开发与测试：允许 http 与本机地址（Mock 供应商）。 */
  allowInsecureLocalhost?: boolean;
}

export interface AdapterDeps {
  fetchImpl?: typeof fetch;
  policy: OutboundPolicy;
}
