import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { assertEmbeddingDim, tenantScopedPool } from 'loopscale-skills';
import { type Pool } from 'pg';
import type PgBoss from 'pg-boss';

import { type CreateAppOptions, createApp, reachable } from './app.js';
import { type ArchiveStorage } from './archives/archive-storage.js';
import { copyArchivesToStorage, createSkillArchives } from './archives/skill-archives.js';
import { createDb } from './db.js';
import { drainEmbeddingBacklog } from './embed/embed-backlog.js';
import { createEmbedEnqueuer, createEmbedSkillHandler, registerEmbedWorker } from './embed/embed-worker.js';
import { registerHealthRoutes } from './handlers/health.js';
import { registerVersionRoutes } from './handlers/version.js';
import { type Logger } from './logger.js';
import { purgeExpiredCounters } from './middleware/request-counter.js';
import { type AppEnv } from './principal-context.js';
import { selectEmbedder } from './providers/embedder-selection.js';
import { createEmbeddingsStore } from './store/embeddings-store.js';
import { repeatAfterSettled } from './time/repeat.js';
import { registerWebhookWorker } from './webhooks/webhook-delivery-worker.js';
import { startWebhookReconciler } from './webhooks/webhook-reconciler.js';
import { createHttpWebhookSender } from './webhooks/webhook-sender.js';
import { buildWebhookPipeline, buildWorkerHandlers } from './wiring.js';
import { composeTerminalHooks, registerWorker } from './worker.js';

const RECONCILER_INTERVAL_MS = 30_000;
const COUNTER_PURGE_INTERVAL_MS = 60_000;
const ARCHIVE_UPKEEP_INTERVAL_MS = 60_000;
const EMBED_BACKLOG_INTERVAL_MS = 3_600_000;

/**
 * What one process of the service runs:
 *   - `all`: migrations, HTTP and workers together, for one replica and for local use;
 *   - `api`: HTTP only;
 *   - `worker`: the queue consumers and periodic work, with the health routes;
 *   - `migrate`: applies the migrations, creates the queues, grants the roles, and exits.
 */
export const PROCESS_KINDS = ['all', 'api', 'worker', 'migrate'] as const;
export type ProcessKind = (typeof PROCESS_KINDS)[number];

export function resolveProcessKind(value: string | undefined): ProcessKind {
  const wanted = (value ?? '').trim().toLowerCase() || 'all';
  const kind = PROCESS_KINDS.find((k) => k === wanted);
  if (kind === undefined) {
    throw new Error(`the process to run must be one of ${PROCESS_KINDS.join(', ')}, got ${JSON.stringify(value)}`);
  }
  return kind;
}

export interface ProcessDeps {
  readonly pool: Pool;
  readonly queue: PgBoss;
  readonly logger: Logger;
  /** The bucket of the skill archives. Absent, they stay in the database. */
  readonly archiveStorage?: ArchiveStorage;
}

export type Drainable = () => Promise<void>;

/** Serves `app` and returns the step that stops it. */
export function startHttp(app: Hono<AppEnv>, port: number, logger: Logger, listening: string): Drainable {
  const server = serve({ fetch: app.fetch, port }, (info) => {
    logger.info({ port: info.port }, listening);
  });
  return () =>
    new Promise<void>((resolve, reject) => {
      server.close((err) => {
        if (err) reject(err);
        else resolve();
      });
    });
}

export function buildApi(deps: ProcessDeps, options: Omit<CreateAppOptions, keyof ProcessDeps>): Hono<AppEnv> {
  return createApp({ ...deps, ...options });
}

/** The worker has no API, but an orchestrator still has to see it alive and ready. */
export function buildWorkerHealth(deps: ProcessDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  registerHealthRoutes(app, async () => ({
    database: await reachable(() => deps.pool.query('SELECT 1')),
    queue: await reachable(() => deps.queue.getQueues()),
  }));
  registerVersionRoutes(app);
  return app;
}

/** Registers every queue consumer and periodic task. Returns the step that stops them. */
export async function startWorkers(deps: ProcessDeps): Promise<Drainable> {
  const { pool, queue, logger } = deps;
  // The repositories get the workspace-scoped view. The raw pool serves only the tables that
  // hold no tenant data and the work that has no workspace yet.
  const scopedDb = createDb(tenantScopedPool(pool));
  const rawDb = createDb(pool);
  const embeddingsStoreFor = (ws: string): ReturnType<typeof createEmbeddingsStore> =>
    createEmbeddingsStore(scopedDb, ws);

  // The dimension is probed at boot only for the stub, which is free. A probe of a network
  // provider would tie the boot to its availability; the embed worker checks every vector.
  const embedder = selectEmbedder();
  if (embedder.provider === 'stub') {
    assertEmbeddingDim(await embedder.embed('boot dimension probe'));
  }
  logger.info({ provider: embedder.provider, model: embedder.model }, 'embedder selected');

  const webhooks = buildWebhookPipeline({ pool, queue, sender: createHttpWebhookSender(), logger });
  const embedEnqueuer = createEmbedEnqueuer({ queue, embeddingsStoreFor, logger });
  const archives = deps.archiveStorage === undefined ? undefined : createSkillArchives(rawDb, deps.archiveStorage);
  const stopOperations = registerWorker({
    queue,
    ...buildWorkerHandlers(pool, logger, composeTerminalHooks(webhooks.onTerminal, embedEnqueuer), archives),
  });
  const stopEmbeds = await registerEmbedWorker({
    queue,
    handler: createEmbedSkillHandler({ embeddingsStoreFor, embedder, logger }),
    db: rawDb,
    logger,
  });
  const stopDeliveries = await registerWebhookWorker({
    queue,
    deliveryHandler: webhooks.deliveryHandler,
    dlqHandler: webhooks.dlqHandler,
  });

  const stopReconciler = startWebhookReconciler(webhooks.reconciler, RECONCILER_INTERVAL_MS, logger);
  /** Repeats a task whose failure is logged and tried again on the next run. */
  const repeat = (failure: string, intervalMs: number, task: () => Promise<unknown>): Drainable =>
    repeatAfterSettled(async () => {
      try {
        await task();
      } catch (err) {
        logger.error({ error: err instanceof Error ? err.message : String(err) }, failure);
      }
    }, intervalMs);

  const embedBacklog = async (): Promise<void> => {
    try {
      await drainEmbeddingBacklog({ db: rawDb, queue, logger });
    } catch (err) {
      logger.error({ error: err instanceof Error ? err.message : String(err) }, 'embedding backlog not enqueued');
    }
  };
  // Not awaited: a long backlog must not delay the boot.
  void embedBacklog();

  const shutdown = new AbortController();
  const stops = [
    stopOperations,
    stopEmbeds,
    stopDeliveries,
    stopReconciler,
    repeat('expired request counters not purged', COUNTER_PURGE_INTERVAL_MS, () => purgeExpiredCounters(rawDb)),
    repeatAfterSettled(embedBacklog, EMBED_BACKLOG_INTERVAL_MS),
  ];
  if (archives !== undefined) {
    stops.push(
      repeat('unused archives not deleted', ARCHIVE_UPKEEP_INTERVAL_MS, () => archives.sweep()),
      repeat('archives not copied to the storage', ARCHIVE_UPKEEP_INTERVAL_MS, async () => {
        const copied = await copyArchivesToStorage({ db: rawDb, scopedDb, archives, logger, signal: shutdown.signal });
        if (copied > 0) logger.info({ copied }, 'archives copied from the database to the storage');
      }),
    );
  }
  return async () => {
    shutdown.abort();
    await Promise.all(stops.map((stop) => stop()));
  };
}
