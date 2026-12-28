import { EventEmitter } from 'node:events';

import type PgBoss from 'pg-boss';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type Db } from '../../src/server/db.js';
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

/** A queue that never has work and records who asks it, and how often it is asked. */
function recordingQueue(): { queue: PgBoss; calls: WorkCall[] } {
  const calls: WorkCall[] = [];
  const work = vi.fn((name: string, options: { pollingIntervalSeconds?: number }) => {
    calls.push({ queue: name, pollingIntervalSeconds: options.pollingIntervalSeconds });
    return Promise.resolve(`worker-${calls.length}`);
  });
  const fetch = vi.fn((name: string) => {
    if (!calls.some((call) => call.queue === name)) {
      calls.push({ queue: name, pollingIntervalSeconds: vi.getMockedSystemTime()!.getTime() / 1_000 });
    }
    return Promise.resolve([]);
  });
  return { queue: Object.assign(new EventEmitter(), { work, fetch }) as unknown as PgBoss, calls };
}

const noopHandler = (): Promise<void> => Promise.resolve();

async function registerAll(pollingIntervalSeconds?: number): Promise<WorkCall[]> {
  const { queue, calls } = recordingQueue();
  const override = pollingIntervalSeconds === undefined ? {} : { pollingIntervalSeconds };
  const stops = [registerWorker({
    queue,
    createHandler: noopHandler,
    updateHandler: noopHandler,
    deleteHandler: noopHandler,
    ...override,
  })];
  stops.push(await registerEmbedWorker({ queue, handler: noopHandler, db: {} as Db, logger: createNoopLogger(), ...override }));
  stops.push(await registerWebhookWorker({ queue, deliveryHandler: noopHandler, dlqHandler: noopHandler, ...override }));
  // The clock starts at zero, so the first time a queue is asked is its interval.
  await vi.advanceTimersByTimeAsync(3_000);
  await Promise.all(stops.map((stop) => stop()));
  return calls.sort((a, b) => a.queue.localeCompare(b.queue));
}

describe('worker poll intervals', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: 0 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('polls every second, and dead letters every two seconds, when no interval is given', async () => {
    expect(await registerAll()).toEqual([
      { queue: JOB_NAMES.CREATE_SKILL, pollingIntervalSeconds: 1 },
      { queue: JOB_NAMES.UPDATE_SKILL, pollingIntervalSeconds: 1 },
      { queue: JOB_NAMES.DELETE_SKILL, pollingIntervalSeconds: 1 },
      { queue: JOB_NAMES.EMBED_SKILL, pollingIntervalSeconds: 1 },
      { queue: EMBED_SKILL_DLQ_QUEUE_NAME, pollingIntervalSeconds: 2 },
      { queue: JOB_NAMES.WEBHOOK_DELIVERY, pollingIntervalSeconds: 1 },
      { queue: WEBHOOK_DELIVERY_DLQ_QUEUE_NAME, pollingIntervalSeconds: 2 },
    ].sort((a, b) => a.queue.localeCompare(b.queue)));
  });

  it('uses the given interval for every consumer, dead letters included', async () => {
    const calls = await registerAll(0.5);
    expect(calls).toHaveLength(7);
    expect(calls.every((call) => call.pollingIntervalSeconds === 0.5)).toBe(true);
  });
});
