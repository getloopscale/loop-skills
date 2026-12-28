import type PgBoss from 'pg-boss';

import { repeatAfterSettled } from '../time/repeat.js';

export interface WorkBatchesOptions<T> {
  readonly pollingIntervalSeconds: number;
  /** Jobs taken per poll and handled at the same time. */
  readonly batchSize: number;
  /** Jobs of a batch with the same key run one after the other, in queue order. */
  readonly orderKey?: (data: T) => string;
}

/**
 * Consumes a queue in batches, settling each job by itself, as soon as it ends. Returns the step
 * that stops taking jobs and waits for those in progress.
 *
 * `queue.work` settles the whole batch when its last job ends. A job that failed and was already
 * being retried by another replica would then be marked completed while it still ran. It also
 * gives a batch in no particular order, so the queue order is restored here.
 */
export function workBatches<T extends object>(
  queue: PgBoss,
  queueName: string,
  options: WorkBatchesOptions<T>,
  handle: (data: T, retryCount: number) => Promise<void>,
): () => Promise<void> {
  const { pollingIntervalSeconds, batchSize, orderKey } = options;
  let stopped = false;

  const settle = async (job: PgBoss.JobWithMetadata<T>): Promise<void> => {
    try {
      await handle(job.data, job.retryCount);
    } catch (err) {
      await queue.fail(queueName, job.id, err instanceof Error ? err : new Error(String(err)));
      return;
    }
    await queue.complete(queueName, job.id);
  };

  /** Handles one batch. Returns whether it was full, which means more work is waiting. */
  const takeBatch = async (): Promise<boolean> => {
    const jobs = await queue.fetch<T>(queueName, { batchSize, includeMetadata: true });
    jobs.sort((a, b) => b.priority - a.priority || a.createdOn.getTime() - b.createdOn.getTime() || (a.id < b.id ? -1 : 1));
    const lanes = new Map<string, Promise<void>>();
    for (const job of jobs) {
      const lane = orderKey?.(job.data) ?? job.id;
      lanes.set(lane, (lanes.get(lane) ?? Promise.resolve()).then(() => settle(job)));
    }
    const outcomes = await Promise.allSettled(lanes.values());
    // A job that could not be settled stays active until it expires, and then it is retried.
    for (const outcome of outcomes) if (outcome.status === 'rejected') queue.emit('error', outcome.reason);
    return jobs.length === batchSize;
  };

  const stopPolling = repeatAfterSettled(async () => {
    try {
      while (!stopped && (await takeBatch()));
    } catch (err) {
      queue.emit('error', err);
    }
  }, pollingIntervalSeconds * 1_000);
  const stop = (): Promise<void> => {
    stopped = true;
    return stopPolling();
  };
  queue.once('stopped', () => void stop());
  return stop;
}
