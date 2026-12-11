import type PgBoss from 'pg-boss';
import { describe, expect, it, vi } from 'vitest';

import { registerEmbedWorker } from '../../src/server/embed/embed-worker.js';
import { createNoopLogger } from '../../src/server/logger.js';
import { EMBED_SKILL_DLQ_QUEUE_NAME, JOB_NAMES, WEBHOOK_DELIVERY_DLQ_QUEUE_NAME } from '../../src/server/queue/queue.js';
import { registerWebhookWorker } from '../../src/server/webhooks/webhook-delivery-worker.js';
import { registerWorker } from '../../src/server/worker.js';

/**
 * The poll interval of each consumer. server.ts registers them without one, so these defaults
 * are the production cadence; integration tests pass a shorter interval to wait less per job.
 */

interface WorkCall {
  readonly queue: string;
  readonly pollingIntervalSeconds: number | undefined;
}

function recordingQueue(): { queue: PgBoss; calls: WorkCall[] } {
  const calls: WorkCall[] = [];
  const work = vi.fn((name: string, options: { pollingIntervalSeconds?: number }) => {
    calls.push({ queue: name, pollingIntervalSeconds: options.pollingIntervalSeconds });
    return Promise.resolve(`worker-${calls.length}`);
  });
  return { queue: { work } as unknown as PgBoss, calls };
}

const noopHandler = (): Promise<void> => Promise.resolve();

async function registerAll(pollingIntervalSeconds?: number): Promise<WorkCall[]> {
  const { queue, calls } = recordingQueue();
  const override = pollingIntervalSeconds === undefined ? {} : { pollingIntervalSeconds };
  await registerWorker({
    queue,
    createHandler: noopHandler,
    updateHandler: noopHandler,
    deleteHandler: noopHandler,
    ...override,
  });
  await registerEmbedWorker({ queue, handler: noopHandler, logger: createNoopLogger(), ...override });
  await registerWebhookWorker({ queue, deliveryHandler: noopHandler, dlqHandler: noopHandler, ...override });
  return calls;
}

describe('worker poll intervals', () => {
  it('polls every second, and dead letters every two seconds, when no interval is given', async () => {
    expect(await registerAll()).toEqual([
      { queue: JOB_NAMES.CREATE_SKILL, pollingIntervalSeconds: 1 },
      { queue: JOB_NAMES.UPDATE_SKILL, pollingIntervalSeconds: 1 },
      { queue: JOB_NAMES.DELETE_SKILL, pollingIntervalSeconds: 1 },
      { queue: JOB_NAMES.EMBED_SKILL, pollingIntervalSeconds: 1 },
      { queue: EMBED_SKILL_DLQ_QUEUE_NAME, pollingIntervalSeconds: 2 },
      { queue: JOB_NAMES.WEBHOOK_DELIVERY, pollingIntervalSeconds: 1 },
      { queue: WEBHOOK_DELIVERY_DLQ_QUEUE_NAME, pollingIntervalSeconds: 2 },
    ]);
  });

  it('uses the given interval for every consumer, dead letters included', async () => {
    const calls = await registerAll(0.5);
    expect(calls).toHaveLength(7);
    expect(calls.every((call) => call.pollingIntervalSeconds === 0.5)).toBe(true);
  });
});
