import { MAX_REFERENCE_IMAGES_PER_NODE, type GenerateParams, type ModelCapabilities } from '@aiw/contracts';
import { AppError } from './errors.js';

export interface ParamIssue {
  field: string;
  message: string;
}

export function getReferenceImageLimit(params: Pick<GenerateParams, 'referenceLimit'>, caps?: ModelCapabilities): number {
  const nodeLimit = params.referenceLimit ?? MAX_REFERENCE_IMAGES_PER_NODE;
  return caps ? Math.min(nodeLimit, caps.imageToImage ? caps.maxReferenceImages : 0) : nodeLimit;
}

/** 规范化提示词：统一换行、去掉首尾空白与行尾空格，不改变语义。 */
export function normalizePrompt(prompt: string): string {
  return prompt
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .trim();
}

export function normalizeParams(params: GenerateParams): GenerateParams {
  const out: GenerateParams = { prompt: normalizePrompt(params.prompt ?? ''), count: params.count ?? 1 };
  if (params.negativePrompt !== undefined && params.negativePrompt !== '') out.negativePrompt = normalizePrompt(params.negativePrompt);
  if (params.size !== undefined) out.size = params.size;
  if (params.quality !== undefined) out.quality = params.quality;
  if (params.seed !== undefined) out.seed = params.seed;
  if (params.transparent !== undefined) out.transparent = params.transparent;
  return out;
}

/** 切换模型时列出不兼容项，供前端提示并要求明确修正。 */
export function incompatibleFields(params: GenerateParams, caps: ModelCapabilities, inputCount: number): ParamIssue[] {
  const issues: ParamIssue[] = [];
  if (inputCount > 0 && !caps.imageToImage) issues.push({ field: 'inputs', message: '该模型不支持参考图' });
  if (inputCount === 0 && !caps.textToImage) issues.push({ field: 'inputs', message: '该模型不支持文生图' });
  if (inputCount > caps.maxReferenceImages) {
    issues.push({ field: 'inputs', message: `该模型最多支持 ${caps.maxReferenceImages} 张参考图，当前 ${inputCount} 张` });
  }
  if (params.size !== undefined && !caps.sizes.some((s) => s.id === params.size)) {
    issues.push({ field: 'size', message: '该模型不支持当前尺寸' });
  }
  if (params.quality !== undefined && !caps.quality.some((q) => q.id === params.quality)) {
    issues.push({ field: 'quality', message: '该模型不支持当前质量档位' });
  }
  if ((params.count ?? 1) > caps.maxOutputs) {
    issues.push({ field: 'count', message: `该模型单次最多输出 ${caps.maxOutputs} 张` });
  }
  if (params.negativePrompt !== undefined && params.negativePrompt !== '' && !caps.supportsNegativePrompt) {
    issues.push({ field: 'negativePrompt', message: '该模型不支持负面提示词' });
  }
  if (params.seed !== undefined && !caps.supportsSeed) issues.push({ field: 'seed', message: '该模型不支持 seed' });
  if (params.transparent && !caps.supportsTransparentBackground) {
    issues.push({ field: 'transparent', message: '该模型不支持透明背景' });
  }
  return issues;
}

/** 服务端提交任务前的最终校验：不支持的字段不发送。 */
export function validateParamsForModel(params: GenerateParams, caps: ModelCapabilities, inputCount: number): GenerateParams {
  const issues = incompatibleFields(params, caps, inputCount);
  if (issues.length) {
    throw new AppError('UNPROCESSABLE', issues.map((i) => i.message).join('；'), { fieldErrors: issues });
  }
  const normalized = normalizeParams(params);
  if (normalized.prompt === '' && inputCount === 0) {
    throw new AppError('UNPROCESSABLE', '请填写提示词或连接参考图', { fieldErrors: [{ field: 'prompt', message: '提示词不能为空' }] });
  }
  return normalized;
}

/** 生成请求中实际发送给供应商的字段（剔除模型不支持项）。 */
export function effectiveParams(params: GenerateParams, caps: ModelCapabilities): GenerateParams {
  const out = normalizeParams(params);
  if (!caps.supportsNegativePrompt) delete out.negativePrompt;
  if (!caps.supportsSeed) delete out.seed;
  if (!caps.supportsTransparentBackground) delete out.transparent;
  if (out.quality !== undefined && !caps.quality.some((q) => q.id === out.quality)) delete out.quality;
  return out;
}
