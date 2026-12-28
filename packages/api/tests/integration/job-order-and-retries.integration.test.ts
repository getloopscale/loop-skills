import { tenantScopedPool, withWorkspaceScope } from 'loopscale-skills';
import { type Pool } from 'pg';
import type PgBoss from 'pg-boss';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';

import { createDb } from '../../src/server/db.js';
import { createNoopLogger } from '../../src/server/logger.js';
import { JOB_NAMES, SKILL_SEND_OPTIONS, type UpdateSkillJobData } from '../../src/server/queue/queue.js';
import { workBatches } from '../../src/server/queue/work-batches.js';
import { createOperationsStore } from '../../src/server/store/operations-store.js';
import { createSkillsStore } from '../../src/server/store/skills-store.js';
import { buildWorkerHandlers } from '../../src/server/wiring.js';
import { registerWorker } from '../../src/server/worker.js';

import { startBoss, TEST_POLLING_INTERVAL_SECONDS } from './_helpers/boss.js';
import { closePool, getPool, truncateAll } from './_helpers/db.js';
import { describeIntegration } from './_helpers/env.js';
import { rlsBoundPool } from './_helpers/rls.js';
import { archivesInMemory, storedFile } from './_helpers/storage.js';

/** What the workers promise about a queue read in batches and by several replicas. */
const WORKSPACE = 'ws_order';
const SCHEMA = 'pgboss_job_order';

describeIntegration('job order and retries', () => {
  let pool: Pool;
  const replicas: PgBoss[] = [];
  const replica = async (): Promise<PgBoss> => {
    const boss = await startBoss({ schema: SCHEMA });
    replicas.push(boss);
    return boss;
  };
  const inWorkspace = <T>(fn: () => Promise<T>): Promise<T> => withWorkspaceScope(WORKSPACE, fn);
  const scopedDb = () => createDb(tenantScopedPool(pool));

  beforeAll(async () => {
    pool = await rlsBoundPool();
  });
  beforeEach(async () => {
    await truncateAll();
    await getPool().query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  });
  afterAll(async () => {
    await getPool().query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await pool.end();
    await closePool();
  });
  const stopReplicas = async (): Promise<void> => {
    await Promise.all(replicas.splice(0).map((boss) => boss.stop({ graceful: false })));
  };

  const createSkill = async (skillId: string): Promise<void> => {
    const archiveKey = await storedFile(WORKSPACE);
    await inWorkspace(() =>
      createSkillsStore(scopedDb(), WORKSPACE).createWithRevision({
        skillId, name: skillId, description: 'v0', archiveKey, contentHash: 'v0', frontmatter: {}, skillMd: 'v0',
      }),
    );
  };
  /** Accepts the update as the API does, up to the moment before its job is enqueued. */
  const acceptOnly = async (skillId: string, content: string): Promise<UpdateSkillJobData> => {
    const job: UpdateSkillJobData = {
      workspaceId: WORKSPACE, operation_id: `op_${skillId}_${content}`, skill_id: skillId, trace_id: 't', mask: ['zippedFilesystem'],
      content_hash: content, payload_b64: Buffer.from(content).toString('base64'), frontmatter: {}, skill_md: content,
    };
    await inWorkspace(() =>
      createOperationsStore(scopedDb(), WORKSPACE).create({ operationId: job.operation_id, skillId, type: JOB_NAMES.UPDATE_SKILL, initialState: 'UPDATING' }),
    );
    return job;
  };
  const enqueue = (boss: PgBoss, job: UpdateSkillJobData) => boss.send(JOB_NAMES.UPDATE_SKILL, job, SKILL_SEND_OPTIONS);
  const consume = (queue: PgBoss, handlers = buildWorkerHandlers(pool, archivesInMemory(pool), createNoopLogger())) =>
    registerWorker({ queue, queueSchema: SCHEMA, pollingIntervalSeconds: TEST_POLLING_INTERVAL_SECONDS, ...handlers });
  const everyOperationDone = async (): Promise<boolean> =>
    (await getPool().query("SELECT 1 FROM operations WHERE state <> 'ACTIVE'")).rows.length === 0;
  const currentContents = async (): Promise<string[]> =>
    (await getPool().query<{ skill_md: string }>(
      'SELECT r.skill_md FROM skills s JOIN skill_revisions r ON r.revision_id = s.latest_revision_id ORDER BY s.skill_id',
    )).rows.map((r) => r.skill_md);
  const until = async (what: string, reached: () => Promise<boolean>): Promise<void> => {
    const deadline = Date.now() + 40_000;
    while (!(await reached())) {
      if (Date.now() > deadline) throw new Error(`${what}: not reached in 40 s`);
      await new Promise((r) => setTimeout(r, 100));
    }
  };

  it('the last update accepted is the current version, with two replicas taking jobs', async () => {
    const boss = await replica();
    const skills = Array.from({ length: 12 }, (_, n) => `skill-${String(n).padStart(2, '0')}`);
    for (const id of skills) await createSkill(id);
    for (const id of skills) for (const content of ['v1', 'v2', 'v3']) await enqueue(boss, await acceptOnly(id, content));

    for (const queue of [boss, await replica()]) consume(queue);
    await until('every update settled', everyOperationDone);
    await stopReplicas();

    expect(await currentContents()).toEqual(skills.map(() => 'v3'));
  });

  it('an update waits for the one accepted before it, even when the older one is being retried', async () => {
    const boss = await replica();
    await createSkill('retried');
    for (const content of ['v1', 'v2']) await enqueue(boss, await acceptOnly('retried', content));
    const handlers = buildWorkerHandlers(pool, archivesInMemory(pool), createNoopLogger());
    const applied: string[] = [];
    consume(boss, {
      ...handlers,
      updateHandler: async (job, retryCount) => {
        if (job.skill_md === 'v1' && retryCount === 0) throw new Error('transient');
        await handlers.updateHandler(job, retryCount);
        applied.push(job.skill_md ?? '');
      },
    });
    await until('both updates settled', everyOperationDone);
    await stopReplicas();

    expect(applied).toEqual(['v1', 'v2']);
    expect(await currentContents()).toEqual(['v2']);
  });

  it('an update enqueued before the one it waits for does not hold the worker', async () => {
    const boss = await replica();
    for (const id of ['crossed', 'neighbour']) await createSkill(id);
    // The first request is still uploading its file when the second one is enqueued.
    const older = await acceptOnly('crossed', 'v1');
    await enqueue(boss, await acceptOnly('crossed', 'v2'));
    consume(boss);
    await new Promise((r) => setTimeout(r, 1_500));
    const startedAt = Date.now();
    await enqueue(boss, older);
    await enqueue(boss, await acceptOnly('neighbour', 'v1'));

    await until('every update settled', everyOperationDone);
    const elapsed = Date.now() - startedAt;
    await stopReplicas();

    expect(await currentContents()).toEqual(['v2', 'v1']);
    expect(elapsed).toBeLessThan(10_000);
    // Waiting is not a failed attempt: the job keeps every retry it had.
    expect((await getPool().query(`SELECT DISTINCT retry_count FROM ${SCHEMA}.job WHERE name = $1`, [JOB_NAMES.UPDATE_SKILL])).rows)
      .toEqual([{ retry_count: 0 }]);
  });

  it('a retry that runs in another batch is not completed by the batch that failed it', async () => {
    const boss = await replica();
    const queue = 'retry_queue';
    await boss.createQueue(queue);
    const attempts: number[] = [];
    // The neighbour keeps the first batch open for longer than the retry delay.
    const handle = async (data: { slow: boolean }, retryCount: number): Promise<void> => {
      if (data.slow) return new Promise((r) => setTimeout(r, 5_000));
      attempts.push(retryCount);
      if (retryCount > 0) await new Promise((r) => setTimeout(r, 6_000));
      throw new Error('fails every time');
    };
    await boss.send(queue, { slow: false }, { retryLimit: 1, retryDelay: 1 });
    await boss.send(queue, { slow: true }, { retryLimit: 0 });
    for (const consumer of [boss, await replica()]) {
      workBatches<{ slow: boolean }>(consumer, queue, { queueSchema: SCHEMA, pollingIntervalSeconds: TEST_POLLING_INTERVAL_SECONDS, batchSize: 2 }, handle);
    }

    const state = async (): Promise<string | undefined> =>
      (await getPool().query<{ state: string }>(`SELECT state FROM ${SCHEMA}.job WHERE name = $1 AND data->>'slow' = 'false'`, [queue])).rows[0]?.state;
    await until('the failing job settled', async () => ['failed', 'completed'].includes((await state()) ?? ''));
    await stopReplicas();

    expect(await state()).toBe('failed');
    expect(attempts).toEqual([0, 1]);
  });
});
