import type { ApiErrorBody, ErrorCode } from '@aiw/contracts';

const BASE = '/api/v1';

/** 前端统一的接口错误：保留 traceId、字段错误与修订号，便于界面给出下一步操作。 */
export class ApiError extends Error {
  readonly status: number;
  readonly code: ErrorCode | 'NETWORK';
  readonly traceId: string;
  readonly fieldErrors?: Array<{ field: string; message: string }>;
  readonly currentRev?: Record<string, number>;
  readonly retryAfter?: number;
  readonly details?: Record<string, unknown>;

  constructor(status: number, code: ErrorCode | 'NETWORK', body: Partial<ApiErrorBody> & { message?: string }) {
    super(body.message ?? '请求失败');
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.traceId = body.traceId ?? '-';
    if (body.fieldErrors) this.fieldErrors = body.fieldErrors;
    if (body.currentRev) this.currentRev = body.currentRev;
    if (body.retryAfter !== undefined) this.retryAfter = body.retryAfter;
    if (body.details) this.details = body.details;
  }

  get isNetwork() {
    return this.code === 'NETWORK';
  }
}

let csrfToken: string | null = null;

export function setCsrfToken(token: string | null) {
  csrfToken = token;
}

export function getCsrfToken() {
  return csrfToken;
}

type Query = Record<string, string | number | boolean | undefined | null>;

export function buildQuery(query?: Query) {
  if (!query) return '';
  const parts: string[] = [];
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === '') continue;
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
  }
  return parts.length ? `?${parts.join('&')}` : '';
}

interface RequestOptions {
  query?: Query;
  body?: unknown;
  signal?: AbortSignal;
  /** 表单上传时直接给 FormData，避免手工设置 Content-Type。 */
  form?: FormData;
  page?: boolean;
}

async function request<T>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
  const url = BASE + path + buildQuery(options.query);
  const headers: Record<string, string> = { accept: 'application/json' };
  let body: BodyInit | undefined;
  if (options.form) {
    body = options.form;
  } else if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  if (method !== 'GET' && method !== 'HEAD') {
    if (csrfToken) headers['x-csrf-token'] = csrfToken;
  }

  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers,
      body,
      credentials: 'same-origin',
      signal: options.signal
    });
  } catch (e) {
    if ((e as Error)?.name === 'AbortError') throw e;
    throw new ApiError(0, 'NETWORK', { message: '网络连接不可用，请检查网络后重试' });
  }

  if (res.status === 204) return undefined as T;

  const text = await res.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }

  if (!res.ok) {
    const body = (parsed ?? {}) as Partial<ApiErrorBody>;
    const code = (body.code ?? 'INTERNAL') as ErrorCode;
    if (res.status === 401 && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('aiw:unauthorized'));
    }
    throw new ApiError(res.status, code, { ...body, message: body.message ?? `请求失败（${res.status}）` });
  }

  const envelope = parsed as { data?: T; traceId?: string } | null;
  if (envelope && typeof envelope === 'object' && 'data' in envelope) {
    if (options.page) return parsed as T;
    return envelope.data as T;
  }
  return parsed as T;
}

export const api = {
  page: <T>(path: string, query: Query, signal?: AbortSignal) =>
    request<{ data: T[]; nextCursor: string | null }>('GET', path, { query, page: true, signal }),
  get: <T>(path: string, query?: Query, signal?: AbortSignal) => request<T>('GET', path, { query, signal }),
  post: <T>(path: string, body?: unknown, query?: Query) => request<T>('POST', path, { body, query }),
  patch: <T>(path: string, body?: unknown, query?: Query) => request<T>('PATCH', path, { body, query }),
  put: <T>(path: string, body?: unknown, query?: Query) => request<T>('PUT', path, { body, query }),
  del: <T>(path: string, query?: Query) => request<T>('DELETE', path, { query }),
  upload: <T>(path: string, form: FormData) => request<T>('POST', path, { form })
};
