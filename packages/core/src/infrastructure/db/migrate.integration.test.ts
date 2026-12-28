import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client, Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { runMigrations } from './migrate.js';

const uri = process.env['LOOPSKILLS_PG_URI'] ?? '';
const describeIntegration = describe.skipIf(uri === '');

// Um BANCO descartável por execução, não um schema.
//
// A primeira versão deste teste isolava por `search_path` e falhou — as migrations qualificam
// `"public"."webhook_endpoints"` explicitamente, então a FK apontava para fora do schema
// isolado. O truque do search_path só funciona quando o DDL é agnóstico de schema, e este não é.
//
// O isolamento importa porque `runMigrations` precisa ser exercitado contra um banco VAZIO —
// a única condição em que o defeito aparece. Rodar contra o banco de teste já migrado provaria
// apenas que reaplicar não quebra, e foi exatamente essa a lacuna que deixou o serviço subir no
// dev host com ZERO tabelas, `/v1/health` em 200 e `/v1/skills` em 500.
const PROBE_DB = 'skills_migrate_probe';

const probeUri = (): string => {
  const u = new URL(uri);
  u.pathname = `/${PROBE_DB}`;
  return u.toString();
};

const MIGRATIONS = fileURLToPath(new URL('./migrations', import.meta.url));

/** A copy of the migrations up to `last`, plus `extra` ones. */
function migrationsUntil(last: string, extra: Record<string, string> = {}): string {
  const folder = mkdtempSync(join(tmpdir(), 'migrations-'));
  cpSync(MIGRATIONS, folder, { recursive: true });
  const journalPath = join(folder, 'meta/_journal.json');
  const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as { entries: { tag: string; when: number; idx: number; version: string; breakpoints: boolean }[] };
  const end = journal.entries.findIndex((entry) => entry.tag.startsWith(last));
  const kept = journal.entries.slice(0, end + 1);
  for (const [tag, statements] of Object.entries(extra)) {
    writeFileSync(join(folder, `${tag}.sql`), statements);
    const previous = kept[kept.length - 1]!;
    kept.push({ ...previous, idx: previous.idx + 1, when: previous.when + 1, tag });
  }
  writeFileSync(journalPath, JSON.stringify({ ...journal, entries: kept }));
  return folder;
}
/** The last migration of 0.19.0. */
const PREVIOUS_RELEASE = '0018';
/** The last migration of 0.20.0, the release that copies the archives to the bucket. */
const COPYING_RELEASE = '0025';

describeIntegration('runMigrations (schema autossuficiente na imagem)', () => {
  const admin = new Pool({ connectionString: uri });

  // pg-pool resolves end() before its sockets close, so a session can still be on its way out
  // when the next DROP runs. WITH (FORCE) would terminate it, and the 57P01 the server sends
  // lands on a client without an error listener. Wait for the sessions to go instead.
  const SESSION_CLOSE_TIMEOUT_MS = 10_000;
  const waitForProbeSessionsToClose = async (): Promise<void> => {
    const deadline = Date.now() + SESSION_CLOSE_TIMEOUT_MS;
    for (;;) {
      const res = await admin.query<{ open: number }>(
        'SELECT count(*)::int AS open FROM pg_stat_activity WHERE datname = $1',
        [PROBE_DB],
      );
      const open = res.rows[0]?.open ?? 0;
      if (open === 0) return;
      if (Date.now() > deadline) {
        throw new Error(
          `${open} session(s) on ${PROBE_DB} still open ${SESSION_CLOSE_TIMEOUT_MS} ms after their pools ended`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  const dropProbeDb = async (): Promise<void> => {
    await waitForProbeSessionsToClose();
    // FORCE stays for a session a crashed earlier run left behind; this process has none by now.
    await admin.query(`DROP DATABASE IF EXISTS ${PROBE_DB} WITH (FORCE)`);
  };

  const recreateProbeDb = async (): Promise<void> => {
    await dropProbeDb();
    await admin.query(`CREATE DATABASE ${PROBE_DB}`);
  };

  beforeAll(recreateProbeDb);

  afterAll(async () => {
    await dropProbeDb();
    await admin.end();
  });

  it('cria o schema a partir de um banco vazio', async () => {
    const p = new Pool({ connectionString: probeUri() });
    try {
      await runMigrations(p);
      const res = await p.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`,
      );
      const tables = new Set(res.rows.map((r) => r.table_name));

      // As que o servidor toca no primeiro request. `skills` é a que devolvia 500.
      expect(tables).toContain('skills');
      expect(tables).toContain('skill_revisions');
      expect(tables).toContain('operations');
      expect(tables).toContain('webhook_deliveries');
    } finally {
      await p.end();
    }
  });

  it('é idempotente — reaplicar sobre um banco já migrado não falha', async () => {
    // O reconciliador recria o container a cada convergência; se a segunda aplicação
    // explodisse, o serviço entraria em crashloop no primeiro deploy subsequente.
    const p = new Pool({ connectionString: probeUri() });
    try {
      await expect(runMigrations(p)).resolves.toBeUndefined();
    } finally {
      await p.end();
    }
  });

  it('serializa aplicações concorrentes em vez de deixá-las colidir', async () => {
    // A M11 troca a CHAVE PRIMÁRIA de `skills`. Duas réplicas subindo juntas contra um banco
    // virgem aplicariam o mesmo DDL ao mesmo tempo; sem o advisory lock uma delas morre com
    // "tuple concurrently updated" ou "relation already exists" — e o container reinicia em
    // loop. O lock é o que torna migrate-no-boot seguro com N réplicas.
    await recreateProbeDb();

    const pools = [0, 1, 2].map(() => new Pool({ connectionString: probeUri() }));
    try {
      const results = await Promise.allSettled(pools.map((p) => runMigrations(p)));
      // Compara a LISTA DE MOTIVOS, não uma contagem: quando este teste reprova, a mensagem
      // já traz o erro do Postgres ("tuple concurrently updated", "relation already exists")
      // em vez de um `false !== true` que obriga a reproduzir à mão para descobrir o porquê.
      const rejected = results.filter((r) => r.status === 'rejected');
      expect(rejected.map((r) => String(r.reason))).toEqual([]);
    } finally {
      await Promise.all(pools.map((p) => p.end()));
    }
  });

  it('each migration is committed by itself, so one that fails keeps those before it', async () => {
    await recreateProbeDb();
    const p = new Pool({ connectionString: probeUri() });
    const folder = migrationsUntil(PREVIOUS_RELEASE, {
      extra_good: 'CREATE TABLE kept (id int);',
      extra_bad: 'CREATE TABLE lost (id int);--> statement-breakpoint\nSELECT 1/0;',
    });
    try {
      await expect(runMigrations(p, folder)).rejects.toThrow('division by zero');
      const { rows } = await p.query("SELECT tablename FROM pg_tables WHERE tablename IN ('kept', 'lost')");
      expect(rows).toEqual([{ tablename: 'kept' }]);
    } finally {
      rmSync(folder, { recursive: true });
      await p.end();
    }
  });

  it('upgrades 0.19.0 while a long transaction runs, without holding the queries that arrive', async () => {
    await recreateProbeDb();
    const p = new Pool({ connectionString: probeUri() });
    const folder = migrationsUntil(PREVIOUS_RELEASE);
    const backup = new Pool({ connectionString: probeUri(), max: 1 });
    try {
      await runMigrations(p, folder);
      // What pg_dump does: it reads the tables and stays in the transaction.
      const dump = await backup.connect();
      await dump.query('BEGIN');
      await dump.query('SELECT 1 FROM skills');

      const upgrade = runMigrations(p);
      const waits: number[] = [];
      for (let n = 0; n < 16; n++) {
        const startedAt = performance.now();
        await p.query('SELECT 1 FROM skills');
        waits.push(performance.now() - startedAt);
        await new Promise((r) => setTimeout(r, 500));
      }
      expect(Math.max(...waits), 'the longest read during the upgrade, in ms').toBeLessThan(5_000);
      await dump.query('COMMIT');
      dump.release();
      await upgrade;
      expect((await p.query("SELECT 1 FROM pg_indexes WHERE indexname = 'embeddings_public_hnsw'")).rows).toHaveLength(1);
    } finally {
      rmSync(folder, { recursive: true });
      await backup.end();
      await p.end();
    }
  }, 120_000);

  it('upgrades the data of 0.19.0 as an owner that row-level security binds', async () => {
    await recreateProbeDb();
    const p = new Pool({ connectionString: probeUri() });
    const folder = migrationsUntil(PREVIOUS_RELEASE);
    const next = migrationsUntil(COPYING_RELEASE);
    const owner = 'migrate_probe_owner';
    let plain: Pool | undefined;
    try {
      await runMigrations(p, folder);
      await p.query(`
        INSERT INTO skills (workspace_id, skill_id, name, description, latest_revision_id, visibility, deleted_at) VALUES
          ('ws_a', 'public', 'n', 'd', 'r1', 'public', NULL), ('ws_a', 'private', 'n', 'd', 'r2', 'private', NULL),
          ('ws_b', 'no-vector', 'n', 'd', 'r3', 'private', NULL), ('ws_b', 'deleted', 'n', 'd', 'r4', 'public', now());
        INSERT INTO skill_revisions (revision_id, workspace_id, skill_id, payload, content_hash, frontmatter)
          SELECT latest_revision_id, workspace_id, skill_id, '\\x00', 'h', '{}' FROM skills;
        INSERT INTO embeddings (id, workspace_id, revision_id, skill_id, provider, model, dimensions, vector)
          SELECT skill_id, workspace_id, latest_revision_id, skill_id, 'stub', 'stub', 1536, array_fill(1, ARRAY[1536])::vector
            FROM skills WHERE skill_id IN ('public', 'private');
        INSERT INTO webhook_endpoints (id, url, secret, workspace_id) VALUES ('e', 'https://hooks.example.com', 's', 'ws_a');
        INSERT INTO webhook_deliveries (id, endpoint_id, event_type, payload, workspace_id, delivered_at) VALUES
          ('d-pending', 'e', 't', '{}', 'ws_a', NULL), ('d-done', 'e', 't', '{}', 'ws_a', now());
      `);
      await p.query(`DROP ROLE IF EXISTS ${owner}`);
      await p.query(`CREATE ROLE ${owner} NOSUPERUSER NOBYPASSRLS`);
      await p.query(`GRANT ALL ON DATABASE ${PROBE_DB} TO ${owner}`);
      await p.query(`
        DO $$ DECLARE t record; BEGIN
          ALTER SCHEMA public OWNER TO ${owner};
          ALTER SCHEMA drizzle OWNER TO ${owner};
          FOR t IN SELECT schemaname, tablename FROM pg_tables WHERE schemaname IN ('public', 'drizzle') LOOP
            EXECUTE format('ALTER TABLE %I.%I OWNER TO ${owner}', t.schemaname, t.tablename);
          END LOOP;
        END $$`);
      plain = new Pool({ connectionString: probeUri(), options: `-c role=${owner}` });

      await runMigrations(plain, next);

      const idsOf = async (query: string): Promise<unknown[]> => (await p.query<{ id: string }>(query)).rows.map((r) => r.id);
      expect(await idsOf('SELECT revision_id AS id FROM embedding_backlog')).toEqual(['r3']);
      expect(await idsOf('SELECT revision_id AS id FROM archive_backlog ORDER BY 1')).toEqual(['r1', 'r2', 'r3']);
      expect(await idsOf('SELECT delivery_id AS id FROM webhook_pending_deliveries')).toEqual(['d-pending']);
      expect(await idsOf('SELECT skill_id AS id FROM embeddings WHERE in_public_catalog')).toEqual(['public']);
      expect(await idsOf("SELECT policyname AS id FROM pg_policies WHERE policyname LIKE '%migration%'")).toEqual([]);
      expect((await plain.query('SELECT 1 FROM skills')).rows, 'the owner is still bound afterwards').toEqual([]);

      // An archive that is only in the database would be out of reach from the next release on.
      await expect(runMigrations(plain)).rejects.toThrow('3 skill versions are not in the bucket yet');
      await p.query('DELETE FROM archive_backlog');
      await expect(runMigrations(plain)).resolves.toBeUndefined();
    } finally {
      for (const copy of [folder, next]) rmSync(copy, { recursive: true });
      await plain?.end();
      await p.query(`REASSIGN OWNED BY ${owner} TO CURRENT_USER`).catch(() => undefined);
      await p.query(`DROP OWNED BY ${owner}`).catch(() => undefined);
      await p.query(`DROP ROLE IF EXISTS ${owner}`);
      await p.end();
    }
  }, 60_000);

  it('upgrades while replicas of 0.19.0 start and wait for its migration lock', async () => {
    await recreateProbeDb();
    const p = new Pool({ connectionString: probeUri() });
    const folder = migrationsUntil(PREVIOUS_RELEASE);
    const PREVIOUS_RELEASE_LOCK = 4_872_119;
    let upgrading = true;
    // 0.19.0 waits for the lock inside a statement, and an index build waits for that statement.
    const oldReplica = async (): Promise<void> => {
      while (upgrading) {
        const boot = new Client({ connectionString: probeUri() });
        await boot.connect();
        await boot.query('SELECT pg_advisory_lock($1)', [PREVIOUS_RELEASE_LOCK]);
        await boot.end();
        await new Promise((r) => setTimeout(r, 20));
      }
    };
    try {
      await runMigrations(p, folder);
      const boots = Promise.all([oldReplica(), oldReplica()]);
      const startedAt = Date.now();
      await runMigrations(p).finally(() => { upgrading = false; });
      await boots;
      expect(Date.now() - startedAt).toBeLessThan(20_000);
    } finally {
      rmSync(folder, { recursive: true });
      await p.end();
    }
  }, 180_000);

  it('a skill made private while the upgrade marks the public vectors does not stay marked', async () => {
    await recreateProbeDb();
    const p = new Pool({ connectionString: probeUri() });
    const folder = migrationsUntil('0023');
    const next = migrationsUntil(COPYING_RELEASE);
    try {
      await runMigrations(p, folder);
      await p.query(`
        INSERT INTO skills (workspace_id, skill_id, name, description, latest_revision_id, visibility)
          SELECT 'ws', 's' || n, 'n', 'd', 'r' || n, 'public' FROM generate_series(1, 400) n;
        INSERT INTO skill_revisions (revision_id, workspace_id, skill_id, payload, content_hash, frontmatter)
          SELECT latest_revision_id, workspace_id, skill_id, '\\x00', 'h', '{}' FROM skills;
        INSERT INTO embeddings (id, workspace_id, revision_id, skill_id, provider, model, dimensions, vector)
          SELECT skill_id, workspace_id, latest_revision_id, skill_id, 'stub', 'stub', 1536,
                 (SELECT array_agg(random())::vector FROM generate_series(1, 1536) WHERE skill_id IS NOT NULL) FROM skills;
      `);
      const upgrade = runMigrations(p, next);
      for (;;) {
        const { rows } = await p.query("SELECT 1 FROM pg_trigger WHERE tgname = 'skills_mark_public_embeddings'");
        if (rows.length > 0) break;
      }
      for (let n = 400; n > 200; n--) await p.query("UPDATE skills SET visibility = 'private' WHERE skill_id = $1", [`s${n}`]);
      await upgrade;

      const { rows } = await p.query<{ visibility: string; marked: boolean; n: number }>(`
        SELECT s.visibility, e.in_public_catalog AS marked, count(*)::int AS n
          FROM skills s JOIN embeddings e USING (workspace_id, skill_id) GROUP BY 1, 2 ORDER BY 1`);
      expect(rows).toEqual([{ visibility: 'private', marked: false, n: 200 }, { visibility: 'public', marked: true, n: 200 }]);
    } finally {
      rmSync(folder, { recursive: true });
      rmSync(next, { recursive: true });
      await p.end();
    }
  }, 120_000);

  it('drops the probe database after its pools end without terminating a closing session', async () => {
    // pg-pool resolves end() once its clients leave the pool, before their sockets close. A
    // DROP DATABASE ... WITH (FORCE) issued right after then terminates those sessions, and the
    // server's 57P01 reaches a client that no longer has an error listener: Vitest reports it as
    // an unhandled error and fails the whole run (observed in CI on this suite). The loop makes
    // the race likely: locally, 13 of 100 cycles hit it without waiting, so 40 cycles miss it
    // by chance well under 1% of the time.
    for (let cycle = 0; cycle < 40; cycle += 1) {
      await recreateProbeDb();
      const pools = [0, 1, 2].map(() => new Pool({ connectionString: probeUri() }));
      await Promise.all(pools.map((p) => p.query('SELECT 1')));
      await Promise.all(pools.map((p) => p.end()));
    }
    await recreateProbeDb();
  }, 60_000);
});
