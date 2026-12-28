import type { Pool } from 'pg';

export interface ServiceRoles {
  /** Role of the HTTP process. */
  readonly api?: string;
  /** Role of the background workers. */
  readonly worker?: string;
}

/** Any number no other advisory lock of the service uses. */
const GRANT_LOCK_ID = 7_402_119;

const ROLE_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

/** What the workers read and write. Credentials, members and bundles are left out. */
const WORKER_TABLES = [
  'skills',
  'skill_revisions',
  'embeddings',
  'embedding_backlog',
  'stored_archives',
  'archive_backlog',
  'operations',
  'webhook_endpoints',
  'webhook_deliveries',
  'webhook_pending_deliveries',
  'request_counters',
] as const;

/**
 * Grants each process the tables it uses. Runs after the migrations, as the role that owns the
 * schema. The roles themselves are created by whoever operates the database; row-level security
 * binds them because neither owns the tables nor may hold BYPASSRLS, which is checked here.
 */
export async function grantServiceRoles(pool: Pool, roles: ServiceRoles): Promise<void> {
  const named = [roles.api, roles.worker].filter((role): role is string => role !== undefined);
  for (const role of named) {
    if (!ROLE_NAME.test(role)) throw new Error(`invalid database role name: ${JSON.stringify(role)}`);
    const { rows } = await pool.query<{ exempt: boolean }>(
      'SELECT rolsuper OR rolbypassrls AS exempt FROM pg_roles WHERE rolname = $1',
      [role],
    );
    if (rows[0] === undefined) throw new Error(`database role ${role} does not exist`);
    if (rows[0].exempt) {
      throw new Error(`database role ${role} is exempt from row-level security, which separates the workspaces`);
    }
    // Migration 0016 opened every workspace to a role called `skills_worker`, when one existed.
    const { rows: opened } = await pool.query("SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND $1 = ANY(roles) LIMIT 1", [role]);
    if (opened.length > 0) throw new Error(`database role ${role} has row-level security policies of its own, use another role`);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Replicas that start together all grant, and PostgreSQL fails the ones that change the same
    // catalog row at the same time.
    await client.query('SELECT pg_advisory_xact_lock($1)', [GRANT_LOCK_ID]);
    for (const role of named) {
      await client.query(`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${role}`);
      await client.query(`GRANT USAGE ON SCHEMA public, pgboss TO ${role}`);
    }
    if (roles.api !== undefined) {
      await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${roles.api}`);
      await client.query(`REVOKE ALL ON public.embedding_backlog, public.archive_backlog FROM ${roles.api}`);
      // Changing the salt would change every publisher id that clients have stored.
      await client.query(`REVOKE INSERT, UPDATE, DELETE ON public.publisher_salt FROM ${roles.api}`);
      // It enqueues jobs and never consumes them.
      await client.query(`GRANT SELECT, INSERT ON ALL TABLES IN SCHEMA pgboss TO ${roles.api}`);
    }
    if (roles.worker !== undefined) {
      await client.query(
        `GRANT SELECT, INSERT, UPDATE, DELETE ON ${WORKER_TABLES.map((t) => `public.${t}`).join(', ')} TO ${roles.worker}`,
      );
      await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA pgboss TO ${roles.worker}`);
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
