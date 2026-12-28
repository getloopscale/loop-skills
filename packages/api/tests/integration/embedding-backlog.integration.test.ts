import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import type PgBoss from 'pg-boss';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';

import { createDb } from '../../src/server/db.js';
import { drainEmbeddingBacklog } from '../../src/server/embed/embed-backlog.js';
import { createNoopLogger } from '../../src/server/logger.js';
import { type EmbedSkillJobData, JOB_NAMES } from '../../src/server/queue/queue.js';


import { startBoss } from './_helpers/boss.js';
import { closePool, getPool, truncateAll } from './_helpers/db.js';
import { describeIntegration } from './_helpers/env.js';

/** Skills published while every embed job failed (#229) get their vector after the upgrade. */

const MIGRATION = readFileSync(
  fileURLToPath(
    new URL('../../../core/src/infrastructure/db/migrations/0020_embedding_backlog.sql', import.meta.url),
  ),
  'utf8',
);

async function seedSkill(workspaceId: string, skillId: string, options: { embedded?: boolean; deleted?: boolean } = {}): Promise<void> {
  const pool = getPool();
  await pool.query(
    `INSERT INTO skills (workspace_id, skill_id, name, description, latest_revision_id, deleted_at)
     VALUES ($1, $2, $2, 'fixture', $2 || '-rev', CASE WHEN $3::boolean THEN now() END)`,
    [workspaceId, skillId, options.deleted ?? false],
  );
  await pool.query(
    `INSERT INTO skill_revisions (revision_id, workspace_id, skill_id, payload, content_hash, frontmatter)
     VALUES ($1 || '-rev', $2, $1, '\\x00', $1, '{}')`,
    [skillId, workspaceId],
  );
  if (options.embedded === true) {
    await pool.query(
      `INSERT INTO embeddings (id, workspace_id, revision_id, skill_id, provider, model, dimensions, vector)
       VALUES ($1, $2, $1 || '-rev', $1, 'stub', 'stub', 1536, array_fill(0, ARRAY[1536])::vector)`,
      [skillId, workspaceId],
    );
  }
}

describeIntegration('embedding backlog', () => {
  let boss: PgBoss;

  beforeAll(async () => {
    boss = await startBoss();
  });
  beforeEach(async () => {
    await truncateAll();
    await boss.purgeQueue(JOB_NAMES.EMBED_SKILL);
  });
  afterAll(async () => {
    await boss.stop();
    await closePool();
  });

  it('the migration lists live skills without a vector, run by an owner that RLS binds', async () => {
    await seedSkill('ws_a', 'missing-a');
    await seedSkill('ws_b', 'missing-b');
    await seedSkill('ws_b', 'embedded', { embedded: true });
    await seedSkill('ws_b', 'deleted', { deleted: true });

    const client = await getPool().connect();
    try {
      // Rolled back at the end: the tables are lent to a plain role, as in a real deployment.
      await client.query('BEGIN');
      await client.query('CREATE ROLE backlog_owner NOLOGIN NOSUPERUSER NOBYPASSRLS');
      await client.query('GRANT USAGE, CREATE ON SCHEMA public TO backlog_owner');
      await client.query('DROP TABLE embedding_backlog');
      await client.query('ALTER TABLE skills OWNER TO backlog_owner');
      await client.query('ALTER TABLE embeddings OWNER TO backlog_owner');
      await client.query('SET LOCAL ROLE backlog_owner');
      await client.query(MIGRATION);
      const listed = await client.query('SELECT workspace_id, skill_id, revision_id FROM embedding_backlog ORDER BY 1');
      expect(listed.rows).toEqual([
        { workspace_id: 'ws_a', skill_id: 'missing-a', revision_id: 'missing-a-rev' },
        { workspace_id: 'ws_b', skill_id: 'missing-b', revision_id: 'missing-b-rev' },
      ]);
      const forced = await client.query(
        `SELECT bool_and(relforcerowsecurity) AS forced FROM pg_class WHERE relname IN ('skills', 'embeddings')`,
      );
      expect(forced.rows).toEqual([{ forced: true }]);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('two workers starting together enqueue each revision once and empty the table', async () => {
    await getPool().query(
      `INSERT INTO embedding_backlog (revision_id, workspace_id, skill_id)
       SELECT 'rev-' || n, 'ws-' || (n % 7), 'skill-' || n FROM generate_series(1, 1200) n`,
    );
    const drain = (): Promise<number> =>
      drainEmbeddingBacklog({ db: createDb(getPool()), queue: boss, logger: createNoopLogger() });

    const enqueued = await Promise.all([drain(), drain()]);

    expect(enqueued[0] + enqueued[1]).toBe(1200);
    const jobs = await getPool().query<{ data: EmbedSkillJobData; dead_letter: string }>(
      `SELECT data, dead_letter FROM pgboss.job WHERE name = $1 AND state = 'created'`,
      [JOB_NAMES.EMBED_SKILL],
    );
    expect(new Set(jobs.rows.map((j) => j.data.revision_id)).size).toBe(1200);
    expect(jobs.rows).toHaveLength(1200);
    expect(jobs.rows.find((j) => j.data.revision_id === 'rev-8')).toEqual({
      data: { workspaceId: 'ws-1', skill_id: 'skill-8', revision_id: 'rev-8' },
      dead_letter: 'embed_skill_dlq',
    });
    expect((await getPool().query('SELECT 1 FROM embedding_backlog')).rows).toHaveLength(0);
  });
});
