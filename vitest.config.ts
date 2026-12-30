import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const rootDir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      '@switchboard/contracts': path.resolve(rootDir, 'packages/contracts/src/index.ts'),
      '@switchboard/acp-client': path.resolve(rootDir, 'packages/acp-client/src/index.ts'),
      '@switchboard/mcp-bus': path.resolve(rootDir, 'packages/mcp-bus/src/index.ts'),
      '@switchboard/server': path.resolve(rootDir, 'apps/server/src/index.ts'),
      '@switchboard/client-runtime': path.resolve(rootDir, 'packages/client-runtime/src/index.ts'),
      '@': path.resolve(rootDir, 'apps/web/src'),
      '@site': path.resolve(rootDir, 'apps/site/src'),
    },
  },
  test: {
    environment: 'node',
    include: [
      'packages/*/src/**/*.test.ts',
      'packages/*/src/**/*.test.tsx',
      'packages/*/test/**/*.test.ts',
      'packages/*/test/**/*.test.tsx',
      'apps/*/src/**/*.test.ts',
      'apps/*/src/**/*.test.tsx',
      'apps/*/test/**/*.test.ts',
      'apps/*/test/**/*.test.tsx',
      'scripts/**/*.test.ts',
    ],
    testTimeout: 45_000,
    hookTimeout: 30_000,
  },
});
