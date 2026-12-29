import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const rootDir = path.dirname(fileURLToPath(import.meta.url));

/**
 * Playwright 真浏览器端到端回归配置：
 * 仅匹配 tests/e2e 下的 e2e 用例，单线程串行执行，避免端口 / 浏览器 / 临时仓库互相争抢。
 */
export default defineConfig({
  resolve: {
    alias: {
      '@switchboard/contracts': path.resolve(rootDir, 'packages/contracts/src/index.ts'),
      '@switchboard/acp-client': path.resolve(rootDir, 'packages/acp-client/src/index.ts'),
      '@switchboard/mcp-bus': path.resolve(rootDir, 'packages/mcp-bus/src/index.ts'),
      '@switchboard/server': path.resolve(rootDir, 'apps/server/src/index.ts'),
      '@switchboard/client-runtime': path.resolve(rootDir, 'packages/client-runtime/src/index.ts'),
      '@': path.resolve(rootDir, 'apps/web/src'),
    },
  },
  test: {
    environment: 'node',
    include: ['tests/e2e/**/*.e2e.test.ts'],
    testTimeout: 120_000,
    hookTimeout: 60_000,
    fileParallelism: false,
    pool: 'forks',
    poolOptions: {
      forks: {
        singleFork: true,
      },
    },
  },
});
