// 生产构建：把 API 与 Worker 各自打包为单文件 ESM，Web 由 Vite 输出静态资源。
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const shared = {
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'esm',
  sourcemap: true,
  external: ['sharp', 'pg-native', 'bufferutil', 'utf-8-validate'],
  logLevel: 'info'
};

await build({
  ...shared,
  entryPoints: [resolve(root, 'apps/server/src/index.ts')],
  outfile: resolve(root, 'apps/server/dist/server.js'),
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" }
});

await build({
  ...shared,
  entryPoints: [resolve(root, 'apps/worker/src/index.ts')],
  outfile: resolve(root, 'apps/worker/dist/worker.js'),
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" }
});
