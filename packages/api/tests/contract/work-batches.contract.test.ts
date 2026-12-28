import { EventEmitter } from 'node:events';

import type PgBoss from 'pg-boss';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { workBatches } from '../../src/server/queue/work-batches.js';

interface Job {
  readonly skill: string;
  readonly n: number;
}

/** Consumes the given batches from a queue double, then finds the queue empty. */
async function consume(batches: Job[][], handle: (data: Job) => Promise<void>, batchSize = 3) {
  const pending = batches.map((batch) =>
    batch.map((data) => ({ id: `${data.skill}-${data.n}`, data, retryCount: 0, priority: 0, expireInSeconds: 60, createdOn: new Date(data.n) })));
  const queue = Object.assign(new EventEmitter(), {
    fetch: vi.fn(() => Promise.resolve(pending.shift() ?? [])),
    complete: vi.fn<(name: string, id: string) => Promise<void>>().mockResolvedValue(),
    fail: vi.fn<(name: string, id: string, err: Error) => Promise<void>>().mockResolvedValue(),
  });
  const stop = workBatches<Job>(
    queue as unknown as PgBoss, 'q', { pollingIntervalSeconds: 0.01, batchSize, orderKey: (d) => d.skill }, handle,
  );
  stops.push(stop);
  await vi.waitFor(() => expect(queue.fetch.mock.calls.length).toBeGreaterThan(batches.length));
  return { queue, stop };
}
const stops: (() => Promise<void>)[] = [];

describe('workBatches', () => {
  afterEach(async () => {
    await Promise.all(stops.splice(0).map((stop) => stop()));
  });

  it('settles each job by itself, so the ones beside a failure are not run twice', async () => {
    const { queue } = await consume([[{ skill: 'a', n: 1 }, { skill: 'b', n: 1 }]], (d) =>
      d.skill === 'b' ? Promise.reject(new Error('boom')) : Promise.resolve());

    expect(queue.fail.mock.calls).toEqual([['q', 'b-1', new Error('boom')]]);
    expect(queue.complete.mock.calls).toEqual([['q', 'a-1']]);
  });

  it('runs different skills together and the jobs of one skill in queue order, however they arrive', async () => {
    const events: string[] = [];
    await consume([[{ skill: 'a', n: 2 }, { skill: 'b', n: 1 }, { skill: 'a', n: 1 }]], async (d) => {
      events.push(`start ${d.skill}${d.n}`);
      await new Promise((r) => setTimeout(r, 5));
      events.push(`end ${d.skill}${d.n}`);
    });

    expect(events.indexOf('start b1')).toBeLessThan(events.indexOf('end a1'));
    expect(events.indexOf('end a1')).toBeLessThan(events.indexOf('start a2'));
  });

  it('reports a job it could not settle and keeps consuming', async () => {
    const reported: unknown[] = [];
    const handled: string[] = [];
    const broken = new Error('connection lost');
    const queue = Object.assign(new EventEmitter(), {
      fetch: vi.fn()
        .mockResolvedValueOnce([{ id: '1', data: { skill: 'a', n: 1 }, retryCount: 0, priority: 0, expireInSeconds: 60, createdOn: new Date() }])
        .mockResolvedValueOnce([{ id: '2', data: { skill: 'b', n: 2 }, retryCount: 0, priority: 0, expireInSeconds: 60, createdOn: new Date() }])
        .mockResolvedValue([]),
      complete: vi.fn().mockRejectedValueOnce(broken).mockResolvedValue(undefined),
      fail: vi.fn(),
    });
    queue.on('error', (err) => reported.push(err));
    stops.push(workBatches<Job>(queue as unknown as PgBoss, 'q', { pollingIntervalSeconds: 0.01, batchSize: 3 }, (d) => {
      handled.push(d.skill);
      return Promise.resolve();
    }));

    await vi.waitFor(() => expect(handled).toEqual(['a', 'b']));
    expect(reported).toEqual([broken]);
  });

  it('fails a job that outlives its expiry and goes on to the next batch', async () => {
    const handled: string[] = [];
    const job = (id: string) => ({ id, data: { skill: id, n: 1 }, retryCount: 0, priority: 0, expireInSeconds: 0.05, createdOn: new Date() });
    const queue = Object.assign(new EventEmitter(), {
      fetch: vi.fn().mockResolvedValueOnce([job('hangs')]).mockResolvedValueOnce([job('next')]).mockResolvedValue([]),
      complete: vi.fn<(name: string, id: string) => Promise<void>>().mockResolvedValue(),
      fail: vi.fn<(name: string, id: string, err: Error) => Promise<void>>().mockResolvedValue(),
    });
    stops.push(workBatches<Job>(queue as unknown as PgBoss, 'q', { pollingIntervalSeconds: 0.01, batchSize: 3 }, (d) => {
      handled.push(d.skill);
      return d.skill === 'hangs' ? new Promise(() => undefined) : Promise.resolve();
    }));

    await vi.waitFor(() => expect(handled).toEqual(['hangs', 'next']));
    expect(queue.fail.mock.calls.map(([, id]) => id)).toEqual(['hangs']);
    await vi.waitFor(() => expect(queue.complete.mock.calls).toEqual([['q', 'next']]));
  });

  it('stopping waits for the job in progress and takes no other', async () => {
    let finish: () => void = () => undefined;
    let ended = false;
    const running = consume([[{ skill: 'a', n: 1 }], [{ skill: 'b', n: 1 }]], async (d) => {
      if (d.skill === 'b') throw new Error('taken after the stop');
      await new Promise<void>((r) => { finish = r; });
      ended = true;
    }, 1).catch(() => undefined);
    await vi.waitFor(() => expect(stops).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 50));
    const stopped = stops.splice(0)[0]?.();
    finish();
    await stopped;

    expect(ended).toBe(true);
    await running;
  });
});
