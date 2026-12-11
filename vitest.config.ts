import { defineConfig } from 'vitest/config';
import { resolve } from 'node:path';

export default defineConfig({
  resolve: {
    alias: {
      '@aiw/contracts': resolve(__dirname, 'packages/contracts/src/index.ts'),
      '@aiw/domain': resolve(__dirname, 'packages/domain/src/index.ts'),
      '@aiw/db': resolve(__dirname, 'packages/db/src/index.ts'),
      '@aiw/providers': resolve(__dirname, 'packages/providers/src/index.ts'),
      '@aiw/storage': resolve(__dirname, 'packages/storage/src/index.ts'),
      '@aiw/testkit': resolve(__dirname, 'packages/testkit/src/index.ts')
    }
  },
  test: {
    globalSetup: ['./scripts/vitest-global-setup.ts'],
    testTimeout: 60_000,
    hookTimeout: 120_000,
    // 集成测试共享一个数据库，必须顺序执行
    fileParallelism: false,
    pool: 'forks',
    poolOptions: { forks: { singleFork: true } },
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          include: ['packages/**/*.test.ts', 'apps/server/src/**/*.unit.test.ts'],
          environment: 'node'
        }
      },
      {
        extends: true,
        test: {
          name: 'integration',
          include: ['tests/integration/**/*.test.ts', 'apps/server/src/**/*.int.test.ts'],
          environment: 'node',
          fileParallelism: false
        }
      }
    ]
  }
});
