import { type AuthVerifier, tenantScopedPool, type WebhookSender } from 'loopscale-skills';
import { type Pool } from 'pg';
import type PgBoss from 'pg-boss';

import { type SkillArchives } from './archives/skill-archives.js';
import { createApiKeyVerifier } from './auth/api-key-verifier.js';
import { createDb } from './db.js';
import { createJsonLogger, type Logger } from './logger.js';
import {
  type CreateSkillJobData,
  type DeleteSkillJobData,
  type UpdateSkillJobData,
} from './queue/queue.js';
import { createApiKeysStore } from './store/api-keys-store.js';
import { createOperationsStore } from './store/operations-store.js';
import { createPendingDeliveriesStore } from './store/pending-deliveries-store.js';
import { createSkillsStore } from './store/skills-store.js';
import { createWebhookEndpointsStore } from './store/webhook-endpoints-store.js';
import {
  createWebhookDeliveryHandler,
  createWebhookDlqHandler,
  type WebhookDeliveryHandler,
} from './webhooks/webhook-delivery-worker.js';
import { createWebhookEnqueuer } from './webhooks/webhook-enqueuer.js';
import { createWebhookReconciler, type WebhookReconciler } from './webhooks/webhook-reconciler.js';
import {
  createCreateSkillHandler,
  createDeleteSkillHandler,
  createUpdateSkillHandler,
  type OnOperationTerminal,
} from './worker.js';

export interface WorkerHandlers {
  readonly createHandler: (data: CreateSkillJobData, retryCount: number) => Promise<void>;
  readonly updateHandler: (data: UpdateSkillJobData, retryCount: number) => Promise<void>;
  readonly deleteHandler: (data: DeleteSkillJobData, retryCount: number) => Promise<void>;
}

/**
 * Build the create/update/delete job handlers from a pool. Shared by the server
 * boot and the integration tests so the worker and HTTP routes use the same
 * persistence wiring. `onTerminal` fires the webhook on operation completion.
 */
export function buildWorkerHandlers(
  pool: Pool,
  logger: Logger = createJsonLogger(),
  onTerminal?: OnOperationTerminal,
  archives?: SkillArchives,
): WorkerHandlers {
  // Scoped: every job opens the scope of its own workspace (see `runOperationJob`), and only
  // this pool turns that scope into `app.workspace_id`, which the RLS policies read.
  const db = createDb(tenantScopedPool(pool));
  const deps = {
    // Factories, nao instancias: cada job e processado no inquilino que o criou.
    skillsStoreFor: (ws: string) => createSkillsStore(db, ws),
    operationsStoreFor: (ws: string) => createOperationsStore(db, ws),
    logger,
    ...(archives !== undefined ? { archives } : {}),
    ...(onTerminal !== undefined ? { onTerminal } : {}),
  };
  return {
    createHandler: createCreateSkillHandler(deps),
    updateHandler: createUpdateSkillHandler(deps),
    deleteHandler: createDeleteSkillHandler(deps),
  };
}

/**
 * The verifier of API keys the service authenticates requests with.
 *
 * It reads `api_keys` through the pool as given, never through `tenantScopedPool`. Resolving the
 * key is what finds the workspace of the request, so no workspace scope exists yet, and the
 * scoped pool refuses every query without one: the service answered each authenticated request
 * with 503 `auth_unavailable` (#165). `api_keys` is left out of row-level security for the same
 * reason (migration 0016).
 */
export function buildApiKeyVerifier(pool: Pool): AuthVerifier {
  return createApiKeyVerifier(createApiKeysStore(createDb(pool)));
}

export interface WebhookPipeline {
  /** Terminal hook: fans an operation's outcome out to the subscribed endpoints. */
  readonly onTerminal: OnOperationTerminal;
  readonly deliveryHandler: WebhookDeliveryHandler;
  readonly dlqHandler: WebhookDeliveryHandler;
  readonly reconciler: WebhookReconciler;
}

export interface WebhookPipelineDeps {
  readonly pool: Pool;
  readonly queue: PgBoss;
  readonly sender: WebhookSender;
  readonly logger: Logger;
}

/**
 * Build the webhook fan-out, the delivery and dead-letter handlers and the reconciler.
 * Shared by the server boot and the integration tests, so both exercise the same wiring.
 */
export function buildWebhookPipeline(deps: WebhookPipelineDeps): WebhookPipeline {
  // Every stage works for the workspace of the delivery at hand, inside that workspace's
  // scope; only the list of workspaces is read without one, from a table outside RLS.
  const scopedDb = createDb(tenantScopedPool(deps.pool));
  const rawDb = createDb(deps.pool);
  const endpointsStoreFor = (workspaceId: string): ReturnType<typeof createWebhookEndpointsStore> =>
    createWebhookEndpointsStore(scopedDb, workspaceId);
  return {
    onTerminal: createWebhookEnqueuer({ endpointsStoreFor, queue: deps.queue, logger: deps.logger }),
    deliveryHandler: createWebhookDeliveryHandler({ endpointsStoreFor, sender: deps.sender, logger: deps.logger }),
    dlqHandler: createWebhookDlqHandler({ endpointsStoreFor, logger: deps.logger }),
    reconciler: createWebhookReconciler({
      pending: createPendingDeliveriesStore(rawDb),
      endpointsStoreFor,
      queue: deps.queue,
      logger: deps.logger,
    }),
  };
}
