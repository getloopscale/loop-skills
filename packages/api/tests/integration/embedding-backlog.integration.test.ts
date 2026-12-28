import type PgBoss from 'pg-boss';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { createDb } from '../../src/server/db.js';
import { drainEmbeddingBacklog } from '../../src/server/embed/embed-backlog.js';
import { registerEmbedWorker } from '../../src/server/embed/embed-worker.js';
import { createNoopLogger } from '../../src/server/logger.js';
import { type EmbedSkillJobData, EMBED_SKILL_DLQ_QUEUE_NAME, JOB_NAMES } from '../../src/server/queue/queue.js';

import { startBoss, TEST_POLLING_INTERVAL_SECONDS } from './_helpers/boss.js';
import { closePool, getPool, truncateAll } from './_helpers/db.js';
import { describeIntegration } from './_helpers/env.js';
import { rlsBoundPool } from './_helpers/rls.js';

/** Skills published while every embed job failed (#229) get their vector after the upgrade. */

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

  it('a skill whose embedding ran out of retries goes back to the list, behind new publishes', async () => {
    const pool = await rlsBoundPool();
    const job: EmbedSkillJobData = { workspaceId: 'ws_a', skill_id: 'unlucky', revision_id: 'unlucky-rev' };
    await boss.send(EMBED_SKILL_DLQ_QUEUE_NAME, job);
    const stop = await registerEmbedWorker({
      queue: boss, handler: () => Promise.resolve(), db: createDb(pool), logger: createNoopLogger(),
      pollingIntervalSeconds: TEST_POLLING_INTERVAL_SECONDS,
    });
    try {
      await vi.waitFor(async () => {
        const { rows } = await getPool().query('SELECT workspace_id, skill_id, revision_id FROM embedding_backlog');
        expect(rows).toEqual([{ workspace_id: 'ws_a', skill_id: 'unlucky', revision_id: 'unlucky-rev' }]);
      }, 10_000);
    } finally {
      await stop();
      await pool.end();
    }

    await drainEmbeddingBacklog({ db: createDb(getPool()), queue: boss, logger: createNoopLogger() });
    await boss.send(JOB_NAMES.EMBED_SKILL, { ...job, revision_id: 'new-rev' });
    const [first] = await boss.fetch<EmbedSkillJobData>(JOB_NAMES.EMBED_SKILL);
    expect(first?.data.revision_id).toBe('new-rev');
  });
});
