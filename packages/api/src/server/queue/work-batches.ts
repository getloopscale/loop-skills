import type PgBoss from 'pg-boss';

export interface WorkBatchesOptions<T> {
  readonly pollingIntervalSeconds: number;
  /** Jobs taken per poll and handled at the same time. */
  readonly batchSize: number;
  /** Jobs of a batch with the same key run one after the other, in queue order. */
  readonly orderKey?: (data: T) => string;
}

/**
 * Consumes a queue in batches, settling each job by itself.
 *
 * pg-boss takes one job per poll by default, so a replica published and embedded one skill per
 * second whatever its load. It also completes or fails a batch as a unit, which would retry the
 * jobs that succeeded beside a failed one; here only the failed job is handed back to its retry
 * policy. A full batch means more work is waiting, and the next poll starts at once.
 */
export async function workBatches<T extends object>(
  queue: PgBoss,
  queueName: string,
  options: WorkBatchesOptions<T>,
  handle: (data: T, retryCount: number) => Promise<void>,
): Promise<void> {
  const { pollingIntervalSeconds, batchSize, orderKey } = options;

  const settle = async (job: PgBoss.JobWithMetadata<T>): Promise<void> => {
    try {
      await handle(job.data, job.retryCount);
    } catch (err) {
      await queue.fail(queueName, job.id, err instanceof Error ? err : new Error(String(err)));
    }
  };

  const workerId: string = await queue.work<T>(queueName, { pollingIntervalSeconds, batchSize, includeMetadata: true }, async (jobs) => {
    const lanes = new Map<string, Promise<void>>();
    for (const job of jobs) {
      const lane = orderKey?.(job.data) ?? job.id;
      lanes.set(lane, (lanes.get(lane) ?? Promise.resolve()).then(() => settle(job)));
    }
    await Promise.all(lanes.values());
    if (jobs.length === batchSize) queue.notifyWorker(workerId);
  });
}
