import type { Protocol } from '@aiw/contracts';
import type { AdapterDeps, ImageAdapter } from './types.js';
import { GeminiAdapter } from './gemini.js';
import { MiniMaxH3ImageAdapter } from './minimax.js';
import { MockAdapter } from './mock.js';
import { OpenAIImagesAdapter } from './openai.js';

/** 协议到适配器的注册表。新增专用协议时在此登记并补测试。 */
export function createAdapterRegistry(deps: AdapterDeps): Map<Protocol, ImageAdapter> {
  const map = new Map<Protocol, ImageAdapter>();
  map.set('mock', new MockAdapter(deps));
  map.set('openai-images', new OpenAIImagesAdapter(deps));
  map.set('gemini', new GeminiAdapter(deps));
  map.set('minimax-h3-image', new MiniMaxH3ImageAdapter(deps));
  return map;
}

export function getAdapter(registry: Map<Protocol, ImageAdapter>, protocol: Protocol): ImageAdapter {
  const adapter = registry.get(protocol);
  if (!adapter) throw new Error(`未注册的协议：${protocol}`);
  return adapter;
}
