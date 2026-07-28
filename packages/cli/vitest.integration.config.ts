import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

const coreSrc = fileURLToPath(new URL('../core/src', import.meta.url));
const apiSrc = fileURLToPath(new URL('../api/src', import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      'loopskills/contract': `${coreSrc}/contract/index.ts`,
      'loopskills/db': `${coreSrc}/infrastructure/db/schema.ts`,
      'loopskills': `${coreSrc}/index.ts`,
      'loopskills-api/validators': `${apiSrc}/validators.ts`,
    },
  },
  test: {
    include: ['tests/integration/**/*.test.ts'],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    fileParallelism: false,
    globals: false,
    passWithNoTests: true,
  },
});
