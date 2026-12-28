import { withWorkspaceScope } from 'loopscale-skills';
import type PgBoss from 'pg-boss';

import { type Logger } from '../logger.js';
import {
  JOB_NAMES,
  type WebhookDeliveryJobData,
  WEBHOOK_DELIVERY_SEND_OPTIONS,
  WEBHOOK_DELIVERY_SINGLETON_SECONDS,
} from '../queue/queue.js';
import { type PendingDeliveriesStore } from '../store/pending-deliveries-store.js';
import { type WebhookEndpointsStore } from '../store/webhook-endpoints-store.js';
import { type Clock, systemClock } from '../time/clock.js';
import { repeatAfterSettled } from '../time/repeat.js';

const DEFAULT_GRACE_MS = 60_000;
/** Far longer than every retry of a delivery, so a sweep never races a live one. */
const DEFAULT_STUCK_GRACE_MS = 600_000;
const DEFAULT_BATCH_LIMIT = 500;
/** A sweep stops taking work after this long and leaves the rest to the next one. */
const DEFAULT_MAX_SWEEP_MS = 20_000;
/** Workspaces re-driven at the same time. Each holds one connection of the pool. */
const WORKSPACE_CONCURRENCY = 4;

export interface WebhookReconcilerDeps {
  readonly pending: PendingDeliveriesStore;
  readonly endpointsStoreFor: (workspaceId: string) => WebhookEndpointsStore;
  readonly queue: PgBoss;
  readonly logger: Logger;
  readonly graceMs?: number;
  readonly stuckGraceMs?: number;
  readonly batchLimit?: number;
  readonly maxSweepMs?: number;
  readonly clock?: Clock;
}

export interface WebhookReconciler {
  /** One sweep. Returns how many deliveries it enqueued again; 0 when another sweep is running. */
  runOnce(): Promise<number>;
}

/**
 * Enqueues again the webhook deliveries that stalled:
 *   - recorded but never enqueued, when the process died between the two;
 *   - enqueued long ago and never settled, when the queue or its dead-letter event was lost.
 *
 * The work comes from `webhook_pending_deliveries`, so a sweep costs what is overdue and not
 * how many workspaces exist. Payloads are then read inside the scope of each workspace.
 */
export function createWebhookReconciler(deps: WebhookReconcilerDeps): WebhookReconciler {
  const clock = deps.clock ?? systemClock;
  const graceMs = deps.graceMs ?? DEFAULT_GRACE_MS;
  const stuckGraceMs = deps.stuckGraceMs ?? DEFAULT_STUCK_GRACE_MS;
  const batchLimit = deps.batchLimit ?? DEFAULT_BATCH_LIMIT;
  const maxSweepMs = deps.maxSweepMs ?? DEFAULT_MAX_SWEEP_MS;

  const redrive = async (workspaceId: string, deliveryIds: readonly string[]): Promise<number> => {
    const deliveries = await deps.endpointsStoreFor(workspaceId).restampUnsettled(deliveryIds);
    if (deliveries.length === 0) return 0;
    await deps.queue.insert(
      deliveries.map((d) => {
        const data: WebhookDeliveryJobData = {
          workspaceId,
          delivery_id: d.id,
          endpoint_id: d.endpointId,
          trace_id: d.traceId, // the original trace survives the new job
          payload: d.payload as Record<string, unknown>,
        };
        return {
          name: JOB_NAMES.WEBHOOK_DELIVERY,
          data,
          ...WEBHOOK_DELIVERY_SEND_OPTIONS,
          singletonKey: d.id,
          singletonSeconds: WEBHOOK_DELIVERY_SINGLETON_SECONDS,
        };
      }),
    );
    deps.logger.info({ workspace_id: workspaceId, deliveries: deliveries.length }, 'webhook reconciler re-drove deliveries');
    return deliveries.length;
  };

  const sweep = async (): Promise<number> => {
    const startedAt = clock.now().getTime();
    const failed: string[] = [];
    let total = 0;

    while (clock.now().getTime() - startedAt < maxSweepMs) {
      const claimed = await deps.pending.claimOverdue(
        new Date(startedAt - graceMs),
        new Date(startedAt - stuckGraceMs),
        batchLimit,
      );
      const byWorkspace = new Map<string, string[]>();
      for (const { workspaceId, deliveryId } of claimed) {
        byWorkspace.set(workspaceId, [...(byWorkspace.get(workspaceId) ?? []), deliveryId]);
      }

      const workspaces = byWorkspace.entries();
      const takeWorkspaces = async (): Promise<void> => {
        for (const [workspaceId, deliveryIds] of workspaces) {
          try {
            // Awaited before the sum: `total += await` reads the total first and loses the
            // counts other workspaces add meanwhile.
            const count = await withWorkspaceScope(workspaceId, () => redrive(workspaceId, deliveryIds));
            total += count;
          } catch (err) {
            failed.push(workspaceId);
            deps.logger.error(
              { workspace_id: workspaceId, err: err instanceof Error ? err.message : String(err) },
              'webhook reconciler sweep of one workspace failed',
            );
          }
        }
      };
      await Promise.all(Array.from({ length: WORKSPACE_CONCURRENCY }, takeWorkspaces));
      if (claimed.length < batchLimit) break;
    }

    if (failed.length > 0) {
      throw new Error(`webhook reconciler: sweep failed for ${failed.length} workspace(s): ${failed.join(', ')}`);
    }
    return total;
  };

  return {
    async runOnce() {
      return (await deps.pending.runExclusively(sweep)) ?? 0;
    },
  };
}

const DEFAULT_HEARTBEAT_EVERY_SWEEPS = 20;

export interface StartWebhookReconcilerOptions {
  readonly heartbeatEverySweeps?: number;
}

/**
 * Sweeps repeatedly, each sweep `intervalMs` after the last one ended. A sweep with nothing to
 * do logs nothing, so a summary line every few sweeps tells an idle reconciler from a stopped
 * one (#180). The returned function stops it and waits for a sweep in progress.
 */
export function startWebhookReconciler(
  reconciler: WebhookReconciler,
  intervalMs: number,
  logger: Logger,
  options: StartWebhookReconcilerOptions = {},
): () => Promise<void> {
  const heartbeatEvery = options.heartbeatEverySweeps ?? DEFAULT_HEARTBEAT_EVERY_SWEEPS;
  let completed = 0;
  let failed = 0;
  let redriven = 0;

  return repeatAfterSettled(async () => {
    try {
      redriven += await reconciler.runOnce();
      completed += 1;
    } catch (err) {
      failed += 1;
      logger.error({ err: err instanceof Error ? err.message : String(err) }, 'webhook reconciler sweep failed');
    }
    if (completed + failed < heartbeatEvery) return;
    logger.info({ sweeps_completed: completed, sweeps_failed: failed, redriven }, 'webhook reconciler heartbeat');
    completed = 0;
    failed = 0;
    redriven = 0;
  }, intervalMs);
}
