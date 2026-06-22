import { defineConfig } from 'drizzle-kit';

const DEFAULT_PG_URI = 'postgresql://loopskills:loopskills@localhost:5432/loopskills';

export default defineConfig({
  schema: './src/infrastructure/db/schema.ts',
  out: './src/infrastructure/db/migrations',
  dialect: 'postgresql',
  dbCredentials: {
    url: process.env['LOOPSKILLS_PG_URI'] ?? DEFAULT_PG_URI,
  },
  strict: true,
  verbose: true,
});
