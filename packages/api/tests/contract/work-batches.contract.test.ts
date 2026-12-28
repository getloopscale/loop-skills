import type PgBoss from 'pg-boss';
import { describe, expect, it, vi } from 'vitest';

import { workBatches } from '../../src/server/queue/work-batches.js';

interface Job {
  readonly skill: string;
  readonly n: number;
}
type BatchHandler = (jobs: { id: string; data: Job; retryCount: number }[]) => Promise<void>;

/** Registers a consumer on a queue double and hands back what pg-boss would call. */
async function consumer(handle: (data: Job) => Promise<void>, batchSize = 3) {
  let deliver: BatchHandler | undefined;
  const queue = {
    work: vi.fn((_name: string, _options: object, handler: BatchHandler) => {
      deliver = handler;
      return Promise.resolve('worker-1');
    }),
    fail: vi.fn(() => Promise.resolve()),
    notifyWorker: vi.fn(),
  };
  await workBatches<Job>(
    queue as unknown as PgBoss,
    'q',
    { pollingIntervalSeconds: 1, batchSize, orderKey: (d) => d.skill },
    handle,
  );
  const run = (...data: Job[]) =>
    deliver?.(data.map((d) => ({ id: `${d.skill}-${d.n}`, data: d, retryCount: 0 }))) ?? Promise.reject(new Error('no consumer'));
  return { queue, run };
}

describe('workBatches', () => {
  it('hands back only the job that failed, so the ones beside it are not run twice', async () => {
    const { queue, run } = await consumer((d) => (d.skill === 'b' ? Promise.reject(new Error('boom')) : Promise.resolve()));

    await run({ skill: 'a', n: 1 }, { skill: 'b', n: 1 });

    expect(queue.fail.mock.calls).toEqual([['q', 'b-1', new Error('boom')]]);
  });

  it('runs different skills together and the jobs of one skill in order', async () => {
    const events: string[] = [];
    const { run } = await consumer(async (d) => {
      events.push(`start ${d.skill}${d.n}`);
      await new Promise((r) => setTimeout(r, 5));
      events.push(`end ${d.skill}${d.n}`);
    });

    await run({ skill: 'a', n: 1 }, { skill: 'a', n: 2 }, { skill: 'b', n: 1 });

    expect(events.indexOf('start b1')).toBeLessThan(events.indexOf('end a1'));
    expect(events.indexOf('end a1')).toBeLessThan(events.indexOf('start a2'));
  });

  it('polls again at once after a full batch, and waits after a partial one', async () => {
    const { queue, run } = await consumer(() => Promise.resolve(), 2);

    await run({ skill: 'a', n: 1 });
    expect(queue.notifyWorker).not.toHaveBeenCalled();

    await run({ skill: 'a', n: 1 }, { skill: 'b', n: 1 });
    expect(queue.notifyWorker).toHaveBeenCalledWith('worker-1');
  });
});
