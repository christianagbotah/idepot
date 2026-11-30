import { defineConfig } from 'vitest/config';
import { resolve } from 'node:path';
import swc from 'unplugin-swc';

const srcAlias = (pkg: string) => resolve(import.meta.dirname, `packages/${pkg}/src/index.ts`);

export default defineConfig({
  plugins: [
    // NestJS relies on emitDecoratorMetadata; vitest's esbuild transform cannot
    // emit it, so TS is transformed through SWC (legacy decorators + metadata).
    swc.vite({ module: { type: 'es6' } }) as never,
  ],
  resolve: {
    alias: {
      '@idepot/testing': srcAlias('testing'),
      '@idepot/domain': srcAlias('domain'),
      '@idepot/auth': srcAlias('auth'),
      '@idepot/contracts': srcAlias('contracts'),
      '@idepot/migration': srcAlias('migration'),
      '@idepot/offline': srcAlias('offline'),
      '@idepot/hardware': srcAlias('hardware'),
      '@idepot/print-templates': srcAlias('print-templates'),
      '@idepot/ui': srcAlias('ui'),
    },
  },
  test: {
    include: [
      'packages/*/src/**/*.test.ts',
      'packages/*/test/**/*.test.ts',
      'apps/*/src/**/*.test.ts',
      'apps/*/test/**/*.test.ts',
      'infra/**/*.test.ts',
      'benchmarks/*/src/**/*.test.ts',
    ],
    exclude: ['**/node_modules/**', '**/dist/**', '**/.next/**'],
    // Each integration test file boots its own database on the shared embedded PG.
    testTimeout: 120_000,
    hookTimeout: 120_000,
    maxConcurrency: 2,
    fileParallelism: true,
    pool: 'forks',
  },
});
