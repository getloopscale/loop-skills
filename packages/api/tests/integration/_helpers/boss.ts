import PgBoss from 'pg-boss';

import {
  createQueue,
  EMBED_SKILL_DLQ_QUEUE_NAME,
  JOB_NAMES,
  WEBHOOK_DELIVERY_DLQ_QUEUE_NAME,
} from '../../../src/server/queue/queue.js';

import { PG_URI } from './env.js';

export interface StartBossOptions {
  /**
   * pg-boss schema for this client. A file whose assertions depend on which worker processed a
   * job passes its own, so workers from other runs or processes on the same database (which
   * poll the default `pgboss` schema) never take its jobs. `truncateAll` only cleans `pgboss`.
   */
  readonly schema?: string;
}

/** Start a real pg-boss bound to the test DB and ensure the job queues. */
export async function startBoss(options: StartBossOptions = {}): Promise<PgBoss> {
  const boss =
    options.schema === undefined
      ? createQueue(PG_URI, { info: () => undefined, error: () => undefined })
      : new PgBoss({ connectionString: PG_URI, schema: options.schema });
  if (options.schema !== undefined) {
    // `createQueue` attaches this listener; an 'error' event without one would crash the run.
    boss.on('error', () => undefined);
  }
  await boss.start();
  await boss.createQueue(JOB_NAMES.CREATE_SKILL);
  await boss.createQueue(JOB_NAMES.UPDATE_SKILL);
  await boss.createQueue(JOB_NAMES.DELETE_SKILL);
  await boss.createQueue(JOB_NAMES.WEBHOOK_DELIVERY);
  await boss.createQueue(WEBHOOK_DELIVERY_DLQ_QUEUE_NAME);
  await boss.createQueue(JOB_NAMES.EMBED_SKILL);
  await boss.createQueue(EMBED_SKILL_DLQ_QUEUE_NAME);
  return boss;
}
