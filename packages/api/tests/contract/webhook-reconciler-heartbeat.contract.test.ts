import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type Logger } from '../../src/server/logger.js';
import { startWebhookReconciler, type WebhookReconciler } from '../../src/server/webhooks/webhook-reconciler.js';

/**
 * getloopscale/loop-skills#180: a sweep that finds nothing to do used to leave no trace, so a log
 * with no reconciler line could not tell an idle reconciler from a stopped one. The running
 * reconciler now writes one summary line per batch of sweeps; a missing summary means it stopped.
 */

interface Line {
  readonly fields: Readonly<Record<string, unknown>>;
  readonly msg: string;
}

function recordingLogger(): { logger: Logger; info: Line[]; error: Line[] } {
  const info: Line[] = [];
  const error: Line[] = [];
  return {
    info,
    error,
    logger: {
      info: (fields, msg) => info.push({ fields, msg }),
      error: (fields, msg) => error.push({ fields, msg }),
    },
  };
}

const INTERVAL_MS = 1_000;
const HEARTBEAT = 'webhook reconciler heartbeat';

describe('startWebhookReconciler heartbeat', () => {
  let stop: (() => Promise<void>) | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    void stop?.();
    stop = undefined;
    vi.useRealTimers();
  });

  it('writes one summary line after each batch of idle sweeps', async () => {
    const reconciler: WebhookReconciler = { runOnce: vi.fn(() => Promise.resolve(0)) };
    const log = recordingLogger();

    stop = startWebhookReconciler(reconciler, INTERVAL_MS, log.logger, { heartbeatEverySweeps: 3 });
    await vi.advanceTimersByTimeAsync(INTERVAL_MS * 2);
    expect(log.info.filter((l) => l.msg === HEARTBEAT)).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    const beats = log.info.filter((l) => l.msg === HEARTBEAT);
    expect(beats).toHaveLength(1);
    expect(beats[0]?.fields).toEqual({ sweeps_completed: 3, sweeps_failed: 0, redriven: 0 });

    await vi.advanceTimersByTimeAsync(INTERVAL_MS * 3);
    expect(log.info.filter((l) => l.msg === HEARTBEAT)).toHaveLength(2);
  });

  it('counts the failed sweeps and the re-driven deliveries of the batch', async () => {
    const results = [2, new Error('one workspace failed'), 1];
    const reconciler: WebhookReconciler = {
      runOnce: vi.fn(() => {
        const next = results.shift();
        return next instanceof Error ? Promise.reject(next) : Promise.resolve(next ?? 0);
      }),
    };
    const log = recordingLogger();

    stop = startWebhookReconciler(reconciler, INTERVAL_MS, log.logger, { heartbeatEverySweeps: 3 });
    await vi.advanceTimersByTimeAsync(INTERVAL_MS * 3);

    expect(log.info.filter((l) => l.msg === HEARTBEAT).map((l) => l.fields)).toEqual([
      { sweeps_completed: 2, sweeps_failed: 1, redriven: 3 },
    ]);
    expect(log.error.map((l) => l.msg)).toEqual(['webhook reconciler sweep failed']);
  });

  it('writes no summary while a sweep never settles, so the silence shows the stall', async () => {
    const reconciler: WebhookReconciler = { runOnce: vi.fn(() => new Promise<number>(() => undefined)) };
    const log = recordingLogger();

    stop = startWebhookReconciler(reconciler, INTERVAL_MS, log.logger, { heartbeatEverySweeps: 2 });
    await vi.advanceTimersByTimeAsync(INTERVAL_MS * 10);

    expect(log.info.filter((l) => l.msg === HEARTBEAT)).toHaveLength(0);
  });

  it('defaults to one summary every twenty sweeps', async () => {
    const reconciler: WebhookReconciler = { runOnce: vi.fn(() => Promise.resolve(0)) };
    const log = recordingLogger();

    stop = startWebhookReconciler(reconciler, INTERVAL_MS, log.logger);
    await vi.advanceTimersByTimeAsync(INTERVAL_MS * 19);
    expect(log.info.filter((l) => l.msg === HEARTBEAT)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(log.info.filter((l) => l.msg === HEARTBEAT)).toHaveLength(1);
  });
});
