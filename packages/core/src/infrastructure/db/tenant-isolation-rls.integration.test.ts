/**
 * Tenant isolation — proof that the database enforces it.
 *
 * WHY THIS FILE PROVISIONS ITS OWN ROLE. The rest of the suite connects as the
 * database owner (usually a superuser), and both are exempt from Row Level
 * Security — a superuser unconditionally, an owner unless FORCE is set. Tests
 * running that way can show that migration 0016 broke nothing; they cannot show
 * that it protects anything.
 *
 * The engine audit of 2026-08-14 found exactly that trap: a test asserting
 * tenant isolation over a connection that structurally could not be isolated,
 * green for five months over a property nobody had measured.
 *
 * Skills carry executable payloads, so the write direction matters as much as
 * the read: planting a skill in another workspace's library would be worse than
 * reading one.
 *
 * @see migrations/0016_rls_fail_closed.sql
 */
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { tenantScopedPool } from './tenant-scoped-pool.js';
import { WorkspaceScopeError, withWorkspaceScope } from './workspace-scope.js';

const PG_URI = process.env['LOOPSKILLS_PG_URI'] ?? process.env['DATABASE_URL'];
const suite = PG_URI ? describe : describe.skip;

const APP_ROLE = 'skills_app_rls_test';
const APP_PASSWORD = 'rls-test';
const WS_A = 'ws-rls-a';
const WS_B = 'ws-rls-b';
/** Skills of workspace B by visibility; each has a current revision, an old one and embeddings. */
const CATALOG = ['public', 'shared', 'private'] as const;

let owner: pg.Pool;
let restrictedRaw: pg.Pool;
let scoped: pg.Pool;

function uriForRole(uri: string, role: string, password: string): string {
  const parsed = new URL(uri);
  parsed.username = role;
  parsed.password = password;
  return parsed.toString();
}

async function dropRole(pool: pg.Pool): Promise<void> {
  const exists = await pool.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [APP_ROLE]);
  if (exists.rowCount === 0) return;
  await pool.query(`DROP OWNED BY ${APP_ROLE}`);
  await pool.query(`DROP ROLE IF EXISTS ${APP_ROLE}`);
}

suite('tenant isolation is enforced by PostgreSQL', () => {
  beforeAll(async () => {
    owner = new pg.Pool({ connectionString: PG_URI as string, max: 4 });
    await dropRole(owner);
    await owner.query(
      `CREATE ROLE ${APP_ROLE} LOGIN PASSWORD '${APP_PASSWORD}' NOSUPERUSER NOBYPASSRLS`,
    );
    await owner.query(`GRANT USAGE ON SCHEMA public TO ${APP_ROLE}`);
    await owner.query(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${APP_ROLE}`,
    );
    await owner.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${APP_ROLE}`);

    for (const ws of [WS_A, WS_B]) {
      await owner.query(
        `INSERT INTO skills (skill_id, workspace_id, name, description)
         VALUES ($1, $2, $3, 'fixture') ON CONFLICT DO NOTHING`,
        [`skill-${ws}`, ws, `skill of ${ws}`],
      );
    }

    const zeros = `[${Array.from({ length: 1536 }, () => 0).join(',')}]`;
    for (const visibility of CATALOG) {
      const id = `catalog-${visibility}`;
      await owner.query(
        `INSERT INTO skills (skill_id, workspace_id, name, description, visibility, latest_revision_id)
         VALUES ($1, $2, $1, 'fixture', $3, $1 || '-current') ON CONFLICT DO NOTHING`,
        [id, WS_B, visibility],
      );
      for (const revision of [`${id}-current`, `${id}-old`]) {
        await owner.query(
          `INSERT INTO skill_revisions (revision_id, workspace_id, skill_id, payload, content_hash, frontmatter)
           VALUES ($1, $2, $3, '\\x00', $1, '{}') ON CONFLICT DO NOTHING`,
          [revision, WS_B, id],
        );
        await owner.query(
          `INSERT INTO embeddings (id, workspace_id, revision_id, skill_id, provider, model, dimensions, vector)
           VALUES ($1, $2, $1, $3, 'stub', 'stub', 1536, $4::vector) ON CONFLICT DO NOTHING`,
          [revision, WS_B, id, zeros],
        );
      }
    }

    const appUri = uriForRole(PG_URI as string, APP_ROLE, APP_PASSWORD);
    restrictedRaw = new pg.Pool({ connectionString: appUri, max: 4 });
    scoped = tenantScopedPool(new pg.Pool({ connectionString: appUri, max: 4 }));
  }, 120_000);

  afterAll(async () => {
    await restrictedRaw?.end();
    await scoped?.end();
    await owner.query(`DELETE FROM skill_revisions WHERE skill_id LIKE 'catalog-%'`);
    await owner.query(`DELETE FROM skills WHERE skill_id LIKE 'catalog-%'`);
    await owner.query(`DELETE FROM skills WHERE skill_id IN ($1, $2, $3)`, [
      `skill-${WS_A}`,
      `skill-${WS_B}`,
      'skill-forged',
    ]);
    await dropRole(owner).catch(() => undefined);
    await owner.end();
  });

  it('the test role can actually be bound by RLS (guards against a vacuous suite)', async () => {
    const { rows } = await restrictedRaw.query<{ bypass: boolean; superuser: boolean }>(
      `SELECT rolbypassrls AS bypass, rolsuper AS superuser
         FROM pg_roles WHERE rolname = current_user`,
    );
    expect(rows[0]?.bypass, 'the role must not hold BYPASSRLS').toBe(false);
    expect(rows[0]?.superuser, 'a superuser bypasses RLS unconditionally').toBe(false);

    const own = await restrictedRaw.query<{ is_owner: boolean }>(
      `SELECT pg_get_userbyid(relowner) = current_user AS is_owner
         FROM pg_class WHERE relname = 'skills'`,
    );
    expect(own.rows[0]?.is_owner, 'an owner is exempt from its own policies').toBe(false);
  });

  it('a request scoped to one workspace reads only that workspace', async () => {
    const seen = await withWorkspaceScope(WS_A, async () => {
      const { rows } = await scoped.query<{ workspace_id: string }>(
        `SELECT workspace_id FROM skills WHERE skill_id IN ($1, $2)`,
        [`skill-${WS_A}`, `skill-${WS_B}`],
      );
      return rows.map((r) => r.workspace_id);
    });
    expect(seen).toEqual([WS_A]);
  });

  it('a statement with no workspace context is refused before reaching the database', async () => {
    await expect(scoped.query(`SELECT workspace_id FROM skills`)).rejects.toBeInstanceOf(
      WorkspaceScopeError,
    );
  });

  it('the database refuses an unscoped read even on a raw connection', async () => {
    const { rows } = await restrictedRaw.query(`SELECT workspace_id FROM skills`);
    expect(rows).toHaveLength(0);
  });

  it('a request cannot plant a skill in another workspace', async () => {
    await expect(
      withWorkspaceScope(WS_A, async () => {
        await scoped.query(
          `INSERT INTO skills (skill_id, workspace_id, name, description)
           VALUES ($1, $2, 'forged', 'forged')`,
          ['skill-forged', WS_B],
        );
      }),
    ).rejects.toThrow(/row-level security/i);
  });

  it('a request cannot update or delete another workspace rows', async () => {
    const { updated, deleted } = await withWorkspaceScope(WS_A, async () => {
      const u = await scoped.query(`UPDATE skills SET description = 'hijacked' WHERE skill_id = $1`, [
        `skill-${WS_B}`,
      ]);
      const d = await scoped.query(`DELETE FROM skills WHERE skill_id = $1`, [`skill-${WS_B}`]);
      return { updated: u.rowCount ?? 0, deleted: d.rowCount ?? 0 };
    });
    expect(updated).toBe(0);
    expect(deleted).toBe(0);

    const survivor = await owner.query<{ description: string }>(
      `SELECT description FROM skills WHERE skill_id = $1`,
      [`skill-${WS_B}`],
    );
    expect(survivor.rows[0]?.description).toBe('fixture');
  });

  /** Rows of workspace B's catalog that a statement with no workspace predicate returns. */
  const catalogRows = async (pool: pg.Pool): Promise<Record<string, string[]>> => {
    const read = async (table: string, column: string): Promise<string[]> => {
      const { rows } = await pool.query<{ found: string }>(
        `SELECT ${column} AS found FROM ${table} WHERE skill_id LIKE 'catalog-%' ORDER BY 1`,
      );
      return rows.map((r) => r.found);
    };
    return {
      skills: await read('skills', 'skill_id'),
      revisions: await read('skill_revisions', 'revision_id'),
      embeddings: await read('embeddings', 'revision_id'),
    };
  };

  it('another workspace reads only the public skill and its current revision', async () => {
    expect(await withWorkspaceScope(WS_A, () => catalogRows(scoped))).toEqual({
      skills: ['catalog-public'],
      revisions: ['catalog-public-current'],
      embeddings: ['catalog-public-current'],
    });
  });

  it('a connection with no workspace context reads no public skill either', async () => {
    const nothing = { skills: [], revisions: [], embeddings: [] };
    expect(await catalogRows(restrictedRaw)).toEqual(nothing);
    const blank = await restrictedRaw.connect();
    try {
      await blank.query(`SELECT set_config('app.workspace_id', '', false)`);
      const { rows } = await blank.query(`SELECT 1 FROM skills`);
      expect(rows).toHaveLength(0);
    } finally {
      blank.release(true);
    }
  });

  it('a deleted public skill leaves the catalog', async () => {
    await owner.query(`UPDATE skills SET deleted_at = now() WHERE skill_id = 'catalog-public'`);
    try {
      expect(await withWorkspaceScope(WS_A, () => catalogRows(scoped))).toEqual({
        skills: [],
        revisions: [],
        embeddings: [],
      });
    } finally {
      await owner.query(`UPDATE skills SET deleted_at = NULL WHERE skill_id = 'catalog-public'`);
    }
  });

  it('a public skill of another workspace cannot be changed, locked or deleted', async () => {
    const counts = await withWorkspaceScope(WS_A, async () => {
      const affected: Record<string, number> = {};
      for (const table of ['skills', 'skill_revisions', 'embeddings']) {
        const where = `WHERE skill_id = 'catalog-public'`;
        affected[`update ${table}`] = (await scoped.query(`UPDATE ${table} SET create_time = now() ${where}`)).rowCount ?? 0;
        affected[`lock ${table}`] = (await scoped.query(`SELECT 1 FROM ${table} ${where} FOR UPDATE`)).rowCount ?? 0;
        affected[`delete ${table}`] = (await scoped.query(`DELETE FROM ${table} ${where}`)).rowCount ?? 0;
      }
      return affected;
    });
    expect(Object.values(counts)).toEqual(Array.from({ length: 9 }, () => 0));
  });

  it('the credential table stays readable without a scope, and that is deliberate', async () => {
    const { rows } = await restrictedRaw.query<{ enabled: boolean }>(
      `SELECT relrowsecurity AS enabled FROM pg_class WHERE relname = 'api_keys'`,
    );
    expect(rows[0]?.enabled).toBe(false);
  });

  it('the distribution token table stays readable without a scope, for the same reason', async () => {
    // The token is what reveals the workspace a distribution request serves (migration 0017).
    const { rows } = await restrictedRaw.query<{ enabled: boolean; forced: boolean }>(
      `SELECT relrowsecurity AS enabled, relforcerowsecurity AS forced FROM pg_class WHERE relname = 'distribution_tokens'`,
    );
    expect(rows[0]).toEqual({ enabled: false, forced: false });
  });

  it('the webhook workspace registry is outside RLS and the endpoints stay forced', async () => {
    // Migration 0018 lifts FORCE on webhook_endpoints to backfill the registry; it must put it back.
    const { rows } = await restrictedRaw.query<{ relname: string; enabled: boolean; forced: boolean }>(
      `SELECT relname, relrowsecurity AS enabled, relforcerowsecurity AS forced
         FROM pg_class WHERE relname IN ('webhook_workspaces', 'webhook_endpoints') ORDER BY relname`,
    );
    expect(rows).toEqual([
      { relname: 'webhook_endpoints', enabled: true, forced: true },
      { relname: 'webhook_workspaces', enabled: false, forced: false },
    ]);
  });
});
