/**
 * Tenant isolation behind a transaction pooler.
 *
 * `tenant-isolation-rls` proves the policies bind when the service owns its connections.
 * This file proves the workspace of a request still reaches every statement when a
 * PgBouncer in transaction mode sits in between, where a client connection maps to a
 * different server connection at each transaction. A workspace kept as a session setting
 * does not survive that: the statement after it can run where the setting was never made,
 * or where another request made its own.
 *
 * The pooler is real (see `_helpers/transaction-pooler.ts`) and holds two server
 * connections, so the requests below cannot each get one.
 */
import { tenantScopedPool, withWorkspaceScope } from 'loopscale-skills';
import { runMigrations } from 'loopscale-skills/migrate';
import pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { closePool, getPool, truncateAll } from './_helpers/db.js';
import { describeIntegration, PG_URI } from './_helpers/env.js';
import {
  POOLER_SERVER_CONNECTIONS,
  startTransactionPooler,
  type TransactionPooler,
} from './_helpers/transaction-pooler.js';

const APP_ROLE = 'skills_app_pooled_test';
const APP_PASSWORD = 'pooled-test';
const MIGRATED_DATABASE = 'skills_pooled_migration';
const WORKSPACES = ['ws-pooled-a', 'ws-pooled-b'] as const;
const SKILLS_PER_WORKSPACE = 3;
const INTERLEAVED_REQUESTS = 200;

let pooler: TransactionPooler;
let pooledRaw: pg.Pool;
let scoped: pg.Pool;

async function dropRole(owner: pg.Pool): Promise<void> {
  // The role owns this database, so one left by an interrupted run would keep the role.
  await owner.query(`DROP DATABASE IF EXISTS ${MIGRATED_DATABASE} WITH (FORCE)`);
  const exists = await owner.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [APP_ROLE]);
  if (exists.rowCount === 0) return;
  await owner.query(`DROP OWNED BY ${APP_ROLE}`);
  await owner.query(`DROP ROLE IF EXISTS ${APP_ROLE}`);
}

function skillIds(workspace: string): string[] {
  return Array.from({ length: SKILLS_PER_WORKSPACE }, (_, i) => `skill-${workspace}-${i}`);
}

describeIntegration('tenant isolation holds behind a transaction pooler', () => {
  beforeAll(async () => {
    const owner = getPool();
    await truncateAll();
    await dropRole(owner);
    await owner.query(
      `CREATE ROLE ${APP_ROLE} LOGIN PASSWORD '${APP_PASSWORD}' NOSUPERUSER NOBYPASSRLS`,
    );
    await owner.query(`GRANT USAGE ON SCHEMA public TO ${APP_ROLE}`);
    await owner.query(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${APP_ROLE}`,
    );
    for (const ws of WORKSPACES) {
      for (const id of skillIds(ws)) {
        await owner.query(
          `INSERT INTO skills (skill_id, name, description, workspace_id) VALUES ($1, $1, 'fixture', $2)`,
          [id, ws],
        );
      }
    }

    pooler = await startTransactionPooler(PG_URI, APP_ROLE, APP_PASSWORD);
    pooledRaw = new pg.Pool({ connectionString: pooler.uri, max: 20 });
    scoped = tenantScopedPool(new pg.Pool({ connectionString: pooler.uri, max: 20 }));
  }, 120_000);

  afterAll(async () => {
    await pooledRaw?.end();
    await scoped?.end();
    pooler?.stop();
    await truncateAll();
    await dropRole(getPool()).catch(() => undefined);
    await closePool();
  });

  it('the pooler really shares server connections between clients (guards against a vacuous suite)', async () => {
    const pids = await Promise.all(
      Array.from({ length: 20 }, async () => {
        const { rows } = await pooledRaw.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid`);
        return rows[0]?.pid;
      }),
    );
    const distinct = new Set(pids);
    expect(distinct.size).toBeGreaterThan(0);
    expect(distinct.size).toBeLessThanOrEqual(POOLER_SERVER_CONNECTIONS);

    const role = await pooledRaw.query<{ bypass: boolean; superuser: boolean }>(
      `SELECT rolbypassrls AS bypass, rolsuper AS superuser FROM pg_roles WHERE rolname = current_user`,
    );
    expect(role.rows[0]).toEqual({ bypass: false, superuser: false });
  });

  it('interleaved requests of two workspaces each read all of their rows and none of the other', async () => {
    const results = await Promise.all(
      Array.from({ length: INTERLEAVED_REQUESTS }, async (_, i) => {
        const ws = WORKSPACES[i % WORKSPACES.length] as string;
        const seen = await withWorkspaceScope(ws, async () => {
          const { rows } = await scoped.query<{ skill_id: string; workspace_id: string }>(
            `SELECT skill_id, workspace_id FROM skills WHERE workspace_id = ANY($1) ORDER BY skill_id`,
            [[...WORKSPACES]],
          );
          return rows;
        });
        return { ws, seen };
      }),
    );

    const foreign = results.filter((r) => r.seen.some((row) => row.workspace_id !== r.ws));
    const incomplete = results.filter(
      (r) => r.seen.filter((row) => row.workspace_id === r.ws).length !== SKILLS_PER_WORKSPACE,
    );
    expect(foreign.length, 'requests that read a row of the other workspace').toBe(0);
    expect(incomplete.length, 'requests that did not read all of their own rows').toBe(0);
  });

  it('a caller transaction on a checked-out connection keeps its workspace for every statement', async () => {
    const results = await Promise.all(
      Array.from({ length: 40 }, async (_, i) => {
        const ws = WORKSPACES[i % WORKSPACES.length] as string;
        return withWorkspaceScope(ws, async () => {
          const client = await scoped.connect();
          try {
            await client.query('BEGIN');
            const first = await client.query<{ workspace_id: string }>(
              `SELECT workspace_id FROM skills WHERE workspace_id = ANY($1)`,
              [[...WORKSPACES]],
            );
            const second = await client.query<{ workspace_id: string }>(
              `SELECT workspace_id FROM skills WHERE workspace_id = ANY($1)`,
              [[...WORKSPACES]],
            );
            await client.query('COMMIT');
            return { ws, rows: [...first.rows, ...second.rows] };
          } finally {
            client.release();
          }
        });
      }),
    );
    for (const r of results) {
      expect(r.rows.map((row) => row.workspace_id)).toEqual(
        Array.from({ length: SKILLS_PER_WORKSPACE * 2 }, () => r.ws),
      );
    }
  });

  it('standalone statements on a checked-out connection each carry the workspace', async () => {
    const results = await Promise.all(
      Array.from({ length: 40 }, async (_, i) => {
        const ws = WORKSPACES[i % WORKSPACES.length] as string;
        return withWorkspaceScope(ws, async () => {
          const client = await scoped.connect();
          try {
            const first = await client.query<{ workspace_id: string }>(
              `SELECT workspace_id FROM skills WHERE workspace_id = ANY($1)`,
              [[...WORKSPACES]],
            );
            const second = await client.query<{ workspace_id: string }>(
              `SELECT workspace_id FROM skills WHERE workspace_id = ANY($1)`,
              [[...WORKSPACES]],
            );
            return { ws, rows: [...first.rows, ...second.rows] };
          } finally {
            client.release();
          }
        });
      }),
    );
    for (const r of results) {
      expect(r.rows.map((row) => row.workspace_id)).toEqual(
        Array.from({ length: SKILLS_PER_WORKSPACE * 2 }, () => r.ws),
      );
    }
  });

  it('a failed statement rolls its transaction back and the next request still reads its rows', async () => {
    await expect(
      withWorkspaceScope(WORKSPACES[0], () => scoped.query(`SELECT 1 FROM table_that_does_not_exist`)),
    ).rejects.toThrow(/does not exist/);

    const { rows } = await withWorkspaceScope(WORKSPACES[1], () =>
      scoped.query<{ workspace_id: string }>(
        `SELECT workspace_id FROM skills WHERE workspace_id = ANY($1)`,
        [[...WORKSPACES]],
      ),
    );
    expect(rows.map((row) => row.workspace_id)).toEqual(
      Array.from({ length: SKILLS_PER_WORKSPACE }, () => WORKSPACES[1]),
    );
  });

  it('no workspace is left on the server connections after the requests end', async () => {
    const settings = await Promise.all(
      Array.from({ length: 20 }, async () => {
        const { rows } = await pooledRaw.query<{ workspace: string | null }>(
          `SELECT current_setting('app.workspace_id', true) AS workspace`,
        );
        return rows[0]?.workspace ?? '';
      }),
    );
    expect(settings.filter((value) => value !== '')).toEqual([]);

    const { rows } = await pooledRaw.query(`SELECT 1 FROM skills`);
    expect(rows).toHaveLength(0);
  });

  it('the schema is not migrated through the pooler, and an up-to-date one starts through it', async () => {
    await getPool().query(`CREATE DATABASE ${MIGRATED_DATABASE} OWNER ${APP_ROLE}`);
    const address = (user: string, password: string): string => {
      const uri = new URL(PG_URI);
      Object.assign(uri, { pathname: `/${MIGRATED_DATABASE}`, username: user, password });
      return uri.toString();
    };
    const admin = new pg.Pool({ connectionString: address(new URL(PG_URI).username, new URL(PG_URI).password) });
    const direct = new pg.Pool({ connectionString: address(APP_ROLE, APP_PASSWORD) });
    const pooled = await startTransactionPooler(address(APP_ROLE, APP_PASSWORD), APP_ROLE, APP_PASSWORD);
    const throughPooler = new pg.Pool({ connectionString: pooled.uri });
    try {
      await admin.query('CREATE EXTENSION vector');

      await expect(runMigrations(throughPooler)).rejects.toThrow('LOOPSKILLS_MIGRATE_PG_URI');
      expect((await direct.query("SELECT 1 FROM pg_tables WHERE tablename = 'skills'")).rows).toEqual([]);

      await runMigrations(direct);
      await expect(runMigrations(throughPooler)).resolves.toBeUndefined();
    } finally {
      await throughPooler.end();
      pooled.stop();
      await direct.end();
      await admin.end();
      await getPool().query(`DROP DATABASE IF EXISTS ${MIGRATED_DATABASE} WITH (FORCE)`);
    }
  }, 120_000);
});
