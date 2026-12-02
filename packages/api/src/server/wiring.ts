import { type Pool } from 'pg';

import { type AuthVerifier, tenantScopedPool } from 'loopskills';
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
import { createSkillsStore } from './store/skills-store.js';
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
): WorkerHandlers {
  // Scoped: every job opens the scope of its own workspace (see `runOperationJob`), and only
  // this pool turns that scope into `app.workspace_id`, which the RLS policies read.
  const db = createDb(tenantScopedPool(pool));
  const deps = {
    // Factories, nao instancias: cada job e processado no inquilino que o criou.
    skillsStoreFor: (ws: string) => createSkillsStore(db, ws),
    operationsStoreFor: (ws: string) => createOperationsStore(db, ws),
    logger,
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
