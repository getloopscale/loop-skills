/** Applies the pending migrations to LOOPSKILLS_PG_URI, with the runner the service uses at boot. */
import { Pool } from 'pg';

import { runMigrations } from '../src/infrastructure/db/migrate.js';

const uri = process.env['LOOPSKILLS_PG_URI'];
if (uri === undefined || uri === '') throw new Error('LOOPSKILLS_PG_URI is not set');

const pool = new Pool({ connectionString: uri });
await runMigrations(pool);
await pool.end();
