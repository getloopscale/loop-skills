import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

const coreSrc = fileURLToPath(new URL('../core/src', import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      'loopskills/migrate': `${coreSrc}/infrastructure/db/migrate.ts`,
      'loopskills/validators': `${coreSrc}/infrastructure/validators.ts`,
      'loopskills/contract': `${coreSrc}/contract/index.ts`,
      'loopskills/db': `${coreSrc}/infrastructure/db/schema.ts`,
      'loopskills': `${coreSrc}/index.ts`,
    },
  },
  test: {
    include: ['tests/integration/**/*.test.ts'],
    testTimeout: 90_000,
    hookTimeout: 90_000,
    fileParallelism: false,
    globals: false,
    passWithNoTests: true,
  },
});
