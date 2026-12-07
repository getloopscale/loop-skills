import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

const coreSrc = fileURLToPath(new URL('../core/src', import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      'loopscale-skills/migrate': `${coreSrc}/infrastructure/db/migrate.ts`,
      'loopscale-skills/validators': `${coreSrc}/infrastructure/validators.ts`,
      'loopscale-skills/contract': `${coreSrc}/contract/index.ts`,
      'loopscale-skills/db': `${coreSrc}/infrastructure/db/schema.ts`,
      'loopscale-skills': `${coreSrc}/index.ts`,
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
