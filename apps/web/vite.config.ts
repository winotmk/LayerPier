import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const dir = path.dirname(fileURLToPath(import.meta.url));

// 开发时前端独立运行，API 与 Socket.IO 代理到本地 API 服务；
// 生产构建产物由 API 同源提供，base 固定为根路径。
export default defineConfig({
  base: '/',
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '@aiw/contracts': path.resolve(dir, '../../packages/contracts/src/index.ts'),
      '@aiw/domain': path.resolve(dir, '../../packages/domain/src/index.ts')
    }
  },
  server: {
    port: 5173,
    strictPort: false,
    proxy: {
      '/api': { target: 'http://127.0.0.1:8080', changeOrigin: false },
      '/socket.io': { target: 'http://127.0.0.1:8080', changeOrigin: false, ws: true }
    }
  },
  build: {
    outDir: 'dist',
    sourcemap: true,
    chunkSizeWarningLimit: 1200
  }
});
