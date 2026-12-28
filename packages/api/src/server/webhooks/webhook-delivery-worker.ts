import { DEFAULT_WORKSPACE_ID, type WebhookSender, withWorkspaceScope } from 'loopscale-skills';
import type PgBoss from 'pg-boss';

import { type Logger } from '../logger.js';
import { JOB_NAMES, type WebhookDeliveryJobData, WEBHOOK_DELIVERY_DLQ_QUEUE_NAME } from '../queue/queue.js';
import { workBatches } from '../queue/work-batches.js';
import { type WebhookEndpointsStore } from '../store/webhook-endpoints-store.js';
import { type Clock, systemClock } from '../time/clock.js';

import { UrlSafetyError } from './url-safety.js';
import { signWebhookBody } from './webhook-signing.js';

export interface WebhookDeliveryDeps {
  /** The store of the delivery's workspace; the handlers open that workspace's scope first. */
  readonly endpointsStoreFor: (workspaceId: string) => WebhookEndpointsStore;
  readonly sender: WebhookSender;
  readonly logger: Logger;
  readonly clock?: Clock;
}

export type WebhookDeliveryHandler = (data: WebhookDeliveryJobData) => Promise<void>;

/**
 * The workspace a delivery job belongs to. Jobs queued before the fan-out carried it were all
 * recorded by a fan-out fixed to the legacy workspace, so that is where their rows are.
 */
function jobWorkspace(data: WebhookDeliveryJobData): string {
  return data.workspaceId ?? DEFAULT_WORKSPACE_ID;
}

/**
 * Deliver one webhook with retry classification:
 *  - 2xx        → delivered (terminal success)
 *  - 3xx / 4xx  → non-retriable failure (terminal; redirect:manual makes 3xx a failure)
 *  - 5xx        → throw → pg-boss retries with backoff, then dead-letters
 *  - network err→ throw → transient retry
 * Idempotent: a delivery already terminal (delivered/failed) is a no-op under retry.
 */
export function createWebhookDeliveryHandler(deps: WebhookDeliveryDeps): WebhookDeliveryHandler {
  const clock = deps.clock ?? systemClock;

  const deliver = async (data: WebhookDeliveryJobData, endpointsStore: WebhookEndpointsStore): Promise<void> => {
    const delivery = await endpointsStore.getDeliveryById(data.delivery_id);
    if (delivery === undefined) {
      return; // delivery row gone (endpoint deleted) — nothing to do
    }
    if (delivery.deliveredAt !== null || delivery.failedAt !== null) {
      return; // idempotent no-op — already terminal
    }

    const endpoint = await endpointsStore.getInternalById(data.endpoint_id);
    if (endpoint === undefined || !endpoint.active) {
      await endpointsStore.markFailed(data.delivery_id);
      deps.logger.error({ delivery_id: data.delivery_id, trace_id: data.trace_id }, 'webhook endpoint missing/inactive — failed');
      return;
    }

    const body = JSON.stringify(data.payload);
    const ts = Math.floor(clock.now().getTime() / 1000);
    const signature = signWebhookBody(endpoint.secret, Buffer.from(body), ts);

    let status: number;
    try {
      const res = await deps.sender.send({
        url: endpoint.url,
        body,
        headers: {
          'content-type': 'application/json',
          'webhook-id': data.delivery_id,
          'webhook-signature': signature,
        },
      });
      status = res.status;
    } catch (err) {
      // Target resolved to a disallowed (private/rebind) address at delivery time —
      // a security failure, never retry; mark the delivery permanently failed.
      if (err instanceof UrlSafetyError) {
        await endpointsStore.markFailed(data.delivery_id);
        deps.logger.error(
          { delivery_id: data.delivery_id, trace_id: data.trace_id, reason: err.reason },
          'webhook target unsafe at delivery time — failed (non-retriable)',
        );
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      deps.logger.info({ delivery_id: data.delivery_id, trace_id: data.trace_id, err: message }, 'webhook send error (will retry)');
      throw err instanceof Error ? err : new Error(message);
    }

    if (status >= 200 && status < 300) {
      await endpointsStore.markDelivered(data.delivery_id);
      deps.logger.info({ delivery_id: data.delivery_id, trace_id: data.trace_id, status }, 'webhook delivered');
      return;
    }
    if (status >= 300 && status < 500) {
      await endpointsStore.markFailed(data.delivery_id);
      deps.logger.error({ delivery_id: data.delivery_id, trace_id: data.trace_id, status }, 'webhook non-retriable failure');
      return;
    }
    // 5xx — transient. Throw so pg-boss retries with backoff (and dead-letters after retryLimit).
    deps.logger.info({ delivery_id: data.delivery_id, trace_id: data.trace_id, status }, 'webhook 5xx (will retry)');
    throw new Error(`webhook endpoint returned ${status}`);
  };

  return (data) => {
    const workspaceId = jobWorkspace(data);
    return withWorkspaceScope(workspaceId, () => deliver(data, deps.endpointsStoreFor(workspaceId)));
  };
}

/** Dead-letter handler — retries exhausted, record the delivery as failed. */
export function createWebhookDlqHandler(deps: Pick<WebhookDeliveryDeps, 'endpointsStoreFor' | 'logger'>): WebhookDeliveryHandler {
  return (data) => {
    const workspaceId = jobWorkspace(data);
    return withWorkspaceScope(workspaceId, async () => {
      await deps.endpointsStoreFor(workspaceId).markFailed(data.delivery_id);
      deps.logger.error(
        { delivery_id: data.delivery_id, workspace_id: workspaceId, trace_id: data.trace_id },
        'webhook delivery dead-lettered (retries exhausted)',
      );
    });
  };
}

/** Deliveries sent at the same time by one replica. Most of each is the receiver's latency. */
const DELIVERY_BATCH_SIZE = 20;

export interface RegisterWebhookWorkerDeps {
  readonly queue: PgBoss;
  readonly deliveryHandler: WebhookDeliveryHandler;
  readonly dlqHandler: WebhookDeliveryHandler;
  /**
   * How often an idle consumer polls for new jobs, in seconds. Defaults to the production
   * cadence; integration tests pass pg-boss's floor (0.5) so each queue hop waits less.
   */
  readonly pollingIntervalSeconds?: number;
}

/** Register the webhook-delivery consumer + its dead-letter consumer. */
export async function registerWebhookWorker(deps: RegisterWebhookWorkerDeps): Promise<() => Promise<void>> {
  const pollingIntervalSeconds = deps.pollingIntervalSeconds ?? 1;
  const deadLetterPollingIntervalSeconds = deps.pollingIntervalSeconds ?? 2;
  const stop = workBatches<WebhookDeliveryJobData>(
    deps.queue,
    JOB_NAMES.WEBHOOK_DELIVERY,
    { pollingIntervalSeconds, batchSize: DELIVERY_BATCH_SIZE },
    (data) => deps.deliveryHandler(data),
  );
  await deps.queue.work<WebhookDeliveryJobData>(
    WEBHOOK_DELIVERY_DLQ_QUEUE_NAME,
    { pollingIntervalSeconds: deadLetterPollingIntervalSeconds },
    async (jobs) => {
      for (const job of jobs) {
        await deps.dlqHandler(job.data);
      }
    },
  );
  return stop;
}
