import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

const coreSrc = fileURLToPath(new URL('../core/src', import.meta.url));
const apiSrc = fileURLToPath(new URL('../api/src', import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      'loopscale-skillregistry/contract': `${coreSrc}/contract/index.ts`,
      'loopscale-skillregistry/db': `${coreSrc}/infrastructure/db/schema.ts`,
      'loopscale-skillregistry': `${coreSrc}/index.ts`,
      'loopscale-skillregistry-api/validators': `${apiSrc}/validators.ts`,
      'loopscale-skillregistry-api/app': `${apiSrc}/server/app.ts`,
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
