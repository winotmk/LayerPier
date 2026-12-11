import { ProviderError, type OutboundPolicy } from './types.js';

export const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;

/** 出站地址校验：仅 HTTPS、固定允许域名与端口，禁止任意重定向。 */
export function assertAllowedUrl(rawUrl: string, policy: OutboundPolicy, opts: { allowHttp?: boolean } = {}): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new ProviderError('invalidParams', '服务地址不是合法 URL');
  }
  const isLocal = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
  if (url.protocol !== 'https:' && !(opts.allowHttp && policy.allowInsecureLocalhost && isLocal)) {
    throw new ProviderError('invalidParams', '服务地址必须使用 HTTPS');
  }
  if (!policy.allowedHosts.includes(url.hostname) && !(policy.allowInsecureLocalhost && isLocal)) {
    throw new ProviderError('invalidParams', `目标域名 ${url.hostname} 不在允许列表中`);
  }
  if (url.port && !['443', '80'].includes(url.port) && !(policy.allowInsecureLocalhost && isLocal)) {
    throw new ProviderError('invalidParams', '仅允许默认端口');
  }
  return url;
}

export interface OutboundRequest {
  url: string;
  init: RequestInit;
  policy: OutboundPolicy;
  timeoutMs: number;
  signal: AbortSignal;
  allowHttp?: boolean;
  fetchImpl?: typeof fetch;
}

export interface OutboundResponse {
  status: number;
  headers: Headers;
  body: Buffer;
}

/** 统一的出站调用：超时、取消、禁止重定向、体积上限与错误分类。 */
export async function outbound(req: OutboundRequest): Promise<OutboundResponse> {
  const url = assertAllowedUrl(req.url, req.policy, { allowHttp: req.allowHttp });
  const doFetch = req.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), req.timeoutMs);
  const onAbort = () => controller.abort(req.signal.reason);
  req.signal.addEventListener('abort', onAbort, { once: true });
  if (req.signal.aborted) onAbort();

  try {
    let res: Response;
    try {
      res = await doFetch(url, { ...req.init, redirect: 'manual', signal: controller.signal });
    } catch (error) {
      if (controller.signal.aborted) {
        throw new ProviderError('timeout', req.signal.aborted ? '请求已取消' : '上游响应超时');
      }
      throw new ProviderError('upstreamError', `无法连接上游服务：${(error as Error).message}`, {
        definitelyNotDispatched: true,
        retryable: true
      });
    }

    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => undefined);
      throw new ProviderError('upstreamError', '上游返回重定向，已拒绝跟随', { httpStatus: res.status, definitelyNotDispatched: true });
    }

    const chunks: Buffer[] = [];
    let total = 0;
    try {
      const reader = res.body?.getReader();
      if (reader) {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > MAX_DOWNLOAD_BYTES * 4) {
            await reader.cancel();
            throw new ProviderError('upstreamError', '上游响应体积超过上限');
          }
          chunks.push(Buffer.from(value));
        }
      }
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      if (controller.signal.aborted) {
        throw new ProviderError('timeout', req.signal.aborted ? '请求已取消' : '读取上游响应超时');
      }
      throw new ProviderError('upstreamError', '读取上游响应失败');
    }
    return { status: res.status, headers: res.headers, body: Buffer.concat(chunks) };
  } finally {
    clearTimeout(timer);
    req.signal.removeEventListener('abort', onAbort);
  }
}

export function mapHttpError(status: number, headers: Headers, bodyText: string): ProviderError {
  const snippet = bodyText.slice(0, 300);
  if (status === 401 || status === 403) {
    return new ProviderError('auth', '上游鉴权失败，请检查渠道密钥', { httpStatus: status, definitelyNotDispatched: true });
  }
  if (status === 400 || status === 422) {
    return new ProviderError('invalidParams', `上游拒绝了请求参数：${snippet}`, { httpStatus: status, definitelyNotDispatched: true });
  }
  if (status === 429) {
    const retryAfter = Number(headers.get('retry-after') ?? '');
    return new ProviderError('rateLimited', '上游限流', {
      httpStatus: status,
      retryable: true,
      definitelyNotDispatched: true,
      retryAfterMs: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : undefined
    });
  }
  if (status >= 500) {
    return new ProviderError('upstreamError', `上游服务错误（${status}）`, { httpStatus: status, definitelyNotDispatched: false });
  }
  return new ProviderError('unknown', `未知的上游响应（${status}）：${snippet}`, { httpStatus: status, definitelyNotDispatched: false });
}

export function decodeBase64Image(b64: string, mime: string) {
  return { data: Buffer.from(b64, 'base64'), mime };
}
