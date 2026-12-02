import { Pool } from 'pg';

import { getPool } from './db.js';
import { PG_URI } from './env.js';

/**
 * A pool whose connections row-level security actually binds.
 *
 * A superuser, or a role with BYPASSRLS, ignores the policies of migration 0016, so a suite
 * that connects as one proves nothing about them. When the test database user already is a
 * plain role, it is used as it is; otherwise a probe role is created and every connection
 * switches to it.
 */
const PROBE_ROLE = 'loopskills_rls_probe';

export async function rlsBoundPool(): Promise<Pool> {
  const admin = getPool();
  const { rows } = await admin.query<{ bypasses: boolean }>(
    'SELECT rolsuper OR rolbypassrls AS bypasses FROM pg_roles WHERE rolname = current_user',
  );
  if (rows[0]?.bypasses !== true) {
    return new Pool({ connectionString: PG_URI });
  }
  await admin.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${PROBE_ROLE}') THEN
        CREATE ROLE ${PROBE_ROLE} NOLOGIN NOSUPERUSER NOBYPASSRLS;
      END IF;
    END $$;
  `);
  await admin.query(`GRANT USAGE ON SCHEMA public TO ${PROBE_ROLE}`);
  await admin.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${PROBE_ROLE}`);
  await admin.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${PROBE_ROLE}`);
  return new Pool({ connectionString: PG_URI, options: `-c role=${PROBE_ROLE}` });
}
