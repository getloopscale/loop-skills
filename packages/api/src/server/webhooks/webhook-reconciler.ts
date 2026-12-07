import { withWorkspaceScope } from 'loopscale-skills';
import type PgBoss from 'pg-boss';

import { type Logger } from '../logger.js';
import {
  JOB_NAMES,
  type WebhookDeliveryJobData,
  WEBHOOK_DELIVERY_SEND_OPTIONS,
  WEBHOOK_DELIVERY_SINGLETON_SECONDS,
} from '../queue/queue.js';
import { type WebhookEndpointsStore } from '../store/webhook-endpoints-store.js';
import { type Clock, systemClock } from '../time/clock.js';

const DEFAULT_GRACE_MS = 60_000;
const DEFAULT_STUCK_GRACE_MS = 600_000; // 10 min ≫ full retry span (avoid racing live retries)
const DEFAULT_BATCH_LIMIT = 100;

export interface WebhookReconcilerDeps {
  /**
   * The workspaces to sweep, read from outside row-level security (migration 0018). The
   * reconciler has no request and so no workspace; it sweeps each one inside its own scope.
   */
  readonly listWorkspaces: () => Promise<readonly string[]>;
  readonly endpointsStoreFor: (workspaceId: string) => WebhookEndpointsStore;
  readonly queue: PgBoss;
  readonly logger: Logger;
  /** Only deliveries older than this are considered orphans (avoid racing live fan-out). */
  readonly graceMs?: number;
  /** Deliveries enqueued but non-terminal longer than this are re-driven (lost DLQ event). */
  readonly stuckGraceMs?: number;
  readonly batchLimit?: number;
  readonly clock?: Clock;
}

export interface WebhookReconciler {
  /** Claim + re-enqueue orphaned and stuck deliveries once. Returns how many were re-driven. */
  runOnce(): Promise<number>;
}

/**
 * Recovers deliveries that were recorded in the outbox but never enqueued (a crash
 * between recordDelivery and queue.send). claimOrphanedDeliveries atomically stamps
 * enqueued_at under FOR UPDATE SKIP LOCKED, so concurrent reconcilers never
 * double-claim; the job singletonKey dedups against any in-flight original send.
 */
export function createWebhookReconciler(deps: WebhookReconcilerDeps): WebhookReconciler {
  const clock = deps.clock ?? systemClock;
  const graceMs = deps.graceMs ?? DEFAULT_GRACE_MS;
  const stuckGraceMs = deps.stuckGraceMs ?? DEFAULT_STUCK_GRACE_MS;
  const batchLimit = deps.batchLimit ?? DEFAULT_BATCH_LIMIT;

  const reenqueue = async (
    workspaceId: string,
    d: { id: string; endpointId: string; traceId: string; payload: unknown },
  ): Promise<void> => {
    const jobData: WebhookDeliveryJobData = {
      workspaceId,
      delivery_id: d.id,
      endpoint_id: d.endpointId,
      trace_id: d.traceId, // EC-1: preserve the original trace across the orphan re-enqueue
      payload: d.payload as Record<string, unknown>,
    };
    await deps.queue.send(JOB_NAMES.WEBHOOK_DELIVERY, jobData, {
      ...WEBHOOK_DELIVERY_SEND_OPTIONS,
      singletonKey: d.id,
      singletonSeconds: WEBHOOK_DELIVERY_SINGLETON_SECONDS,
    });
  };

  const sweep = async (workspaceId: string, now: number): Promise<number> => {
    const store = deps.endpointsStoreFor(workspaceId);
    const orphans = await store.claimOrphanedDeliveries(new Date(now - graceMs), batchLimit);
    for (const orphan of orphans) {
      await reenqueue(workspaceId, orphan);
    }
    // Stuck = enqueued but never terminal (e.g. a lost dead-letter event). The
    // singletonKey dedups against any still-live original job.
    const stuck = await store.listStuckDeliveries(new Date(now - stuckGraceMs), batchLimit);
    for (const d of stuck) {
      await reenqueue(workspaceId, d);
    }
    if (orphans.length + stuck.length > 0) {
      deps.logger.info(
        { workspace_id: workspaceId, orphans: orphans.length, stuck: stuck.length },
        'webhook reconciler re-drove deliveries',
      );
    }
    return orphans.length + stuck.length;
  };

  return {
    async runOnce() {
      const now = clock.now().getTime();
      let total = 0;
      const failed: string[] = [];
      for (const workspaceId of await deps.listWorkspaces()) {
        // One workspace that fails must not leave the others' deliveries stranded, so the
        // sweep goes on, logs which workspace failed and why, and fails as a whole at the end.
        try {
          total += await withWorkspaceScope(workspaceId, () => sweep(workspaceId, now));
        } catch (err) {
          failed.push(workspaceId);
          deps.logger.error(
            { workspace_id: workspaceId, err: err instanceof Error ? err.message : String(err) },
            'webhook reconciler sweep of one workspace failed',
          );
        }
      }
      if (failed.length > 0) {
        throw new Error(`webhook reconciler: sweep failed for ${failed.length} workspace(s): ${failed.join(', ')}`);
      }
      return total;
    },
  };
}

/** At the 30 s interval of the server, one summary line every ten minutes. */
const DEFAULT_HEARTBEAT_EVERY_SWEEPS = 20;

export interface StartWebhookReconcilerOptions {
  /** How many settled sweeps go into one heartbeat line. */
  readonly heartbeatEverySweeps?: number;
}

/**
 * Start the reconciler on an interval; returns a stop function (clears the timer).
 *
 * An idle sweep logs nothing, so the running reconciler writes one heartbeat line per batch of
 * settled sweeps, with how many completed, failed and re-drove deliveries. A log with no recent
 * heartbeat means the reconciler stopped or its sweeps hang (getloopscale/loop-skills#180).
 */
export function startWebhookReconciler(
  reconciler: WebhookReconciler,
  intervalMs: number,
  logger: Logger,
  options: StartWebhookReconcilerOptions = {},
): () => void {
  const heartbeatEvery = options.heartbeatEverySweeps ?? DEFAULT_HEARTBEAT_EVERY_SWEEPS;
  let completed = 0;
  let failed = 0;
  let redriven = 0;

  const settled = (): void => {
    if (completed + failed < heartbeatEvery) return;
    logger.info({ sweeps_completed: completed, sweeps_failed: failed, redriven }, 'webhook reconciler heartbeat');
    completed = 0;
    failed = 0;
    redriven = 0;
  };

  const timer = setInterval(() => {
    reconciler.runOnce().then(
      (count) => {
        completed += 1;
        redriven += count;
        settled();
      },
      (err: unknown) => {
        failed += 1;
        logger.error({ err: err instanceof Error ? err.message : String(err) }, 'webhook reconciler sweep failed');
        settled();
      },
    );
  }, intervalMs);
  timer.unref?.();
  return () => {
    clearInterval(timer);
  };
}
