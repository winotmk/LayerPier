import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import sharp from 'sharp';

export type MockMode = 'ok' | 'rateLimit' | 'timeout' | 'serverError' | 'contentRejected' | 'noImage' | 'auth' | 'partial';

export interface MockBehavior {
  mode: MockMode;
  delayMs: number;
  /** partial 模式下实际返回张数 */
  partialCount: number;
}

export interface MockCall {
  id: number;
  at: string;
  path: string;
  model: string;
  promptDigest: string;
  imageCount: number;
  requestedCount: number;
  idempotencyKey: string | null;
  mode: MockMode;
}

/**
 * 确定性模拟上游：保存调用计数与脱敏输入摘要，
 * 可模拟成功、超时、限流、内容拦截、无图与部分返回。仅开发与自动化测试使用。
 */
export class MockUpstream {
  private server: Server | null = null;
  private behavior: MockBehavior = { mode: 'ok', delayMs: 0, partialCount: 1 };
  private calls: MockCall[] = [];
  private cache = new Map<string, { status: number; body: string }>();
  private seq = 0;

  async start(port = 0): Promise<string> {
    this.server = createServer((req, res) => {
      void this.handle(req, res);
    });
    await new Promise<void>((resolve) => this.server!.listen(port, '127.0.0.1', () => resolve()));
    const addr = this.server.address();
    const p = typeof addr === 'object' && addr ? addr.port : port;
    return `http://127.0.0.1:${p}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server?.close(() => resolve()) ?? resolve());
    this.server = null;
  }

  setBehavior(b: Partial<MockBehavior>): void {
    this.behavior = { ...this.behavior, ...b };
  }

  getCalls(): MockCall[] {
    return [...this.calls];
  }

  reset(): void {
    this.calls = [];
    this.cache.clear();
    this.behavior = { mode: 'ok', delayMs: 0, partialCount: 1 };
  }

  private async handle(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks);
    const url = req.url ?? '/';

    if (url === '/health') return json(res, 200, { ok: true });
    if (url === '/models') return json(res, 200, { models: ['mock-image-1', 'mock-image-2'] });
    if (url === '/__calls') return json(res, 200, { calls: this.calls });
    if (url === '/__reset') {
      this.reset();
      return json(res, 200, { ok: true });
    }
    if (url === '/__config') {
      const body = JSON.parse(raw.toString('utf8') || '{}') as Partial<MockBehavior>;
      this.setBehavior(body);
      return json(res, 200, this.behavior);
    }
    if (url !== '/generate') return json(res, 404, { error: { message: 'not found' } });

    const body = JSON.parse(raw.toString('utf8') || '{}') as {
      idempotencyKey?: string;
      model?: string;
      prompt?: string;
      count?: number;
      size?: string;
      images?: Array<{ b64: string }>;
    };
    const idem = body.idempotencyKey ?? null;
    if (idem && this.cache.has(idem)) {
      const cached = this.cache.get(idem)!;
      return json(res, cached.status, JSON.parse(cached.body));
    }

    this.seq += 1;
    this.calls.push({
      id: this.seq,
      at: new Date().toISOString(),
      path: url,
      model: body.model ?? '',
      promptDigest: createHash('sha256').update(body.prompt ?? '').digest('hex').slice(0, 16),
      imageCount: body.images?.length ?? 0,
      requestedCount: body.count ?? 1,
      idempotencyKey: idem,
      mode: this.behavior.mode
    });

    if (this.behavior.delayMs > 0) await new Promise((r) => setTimeout(r, this.behavior.delayMs));

    const mode = this.behavior.mode;
    const respond = (status: number, payload: unknown) => {
      const text = JSON.stringify(payload);
      if (idem) this.cache.set(idem, { status, body: text });
      json(res, status, payload);
    };

    if (mode === 'auth') return respond(401, { error: { message: 'invalid api key' } });
    if (mode === 'rateLimit') {
      res.setHeader('retry-after', '1');
      return respond(429, { error: { message: 'rate limited' } });
    }
    if (mode === 'serverError') return respond(500, { error: { message: 'internal error' } });
    if (mode === 'contentRejected') return respond(200, { error: { category: 'contentRejected', message: '内容被安全策略拦截' } });
    if (mode === 'noImage') return respond(200, { images: [], upstreamId: `mock-${this.seq}` });
    if (mode === 'timeout') return respond(504, { error: { message: 'gateway timeout' } });

    const requested = Math.max(1, Math.min(4, body.count ?? 1));
    const count = mode === 'partial' ? Math.min(this.behavior.partialCount, requested) : requested;
    const [w, h] = parseSize(body.size);
    const images = [];
    for (let i = 0; i < count; i++) {
      const seed = createHash('sha256').update(`${body.prompt ?? ''}|${i}|${body.model ?? ''}`).digest();
      const color = { r: seed[0]!, g: seed[1]!, b: seed[2]!, alpha: 1 };
      const png = await sharp({ create: { width: w, height: h, channels: 4, background: color } }).png().toBuffer();
      images.push({ b64: png.toString('base64'), mime: 'image/png' });
    }
    return respond(200, {
      images,
      upstreamId: `mock-${this.seq}`,
      usage: { images: count, amount: (count * 0.04).toFixed(2), currency: 'USD' },
      warnings: mode === 'partial' ? [`仅返回 ${count} 张`] : []
    });
  }
}

function parseSize(size?: string): [number, number] {
  const m = /^(\d+)x(\d+)$/.exec(size ?? '');
  if (m) return [Math.min(1536, Number(m[1])), Math.min(1536, Number(m[2]))];
  return [512, 512];
}

function json(res: import('node:http').ServerResponse, status: number, payload: unknown): void {
  const text = JSON.stringify(payload);
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  res.end(text);
}
