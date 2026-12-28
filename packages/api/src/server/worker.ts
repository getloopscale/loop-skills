import {
  NonRetriableOperationError,
  VersionRejectedError,
  type WebhookEventType,
  DEFAULT_WORKSPACE_ID,
  withWorkspaceScope,
} from 'loopscale-skills';
import type PgBoss from 'pg-boss';

import { type SkillArchives } from './archives/skill-archives.js';
import { type Logger } from './logger.js';
import { SkillAlreadyExistsError } from './persistence/pg-errors.js';
import {
  type CreateSkillJobData,
  type DeleteSkillJobData,
  JOB_NAMES,
  MAX_SKILL_RETRY,
  type UpdateSkillJobData,
} from './queue/queue.js';
import { workBatches } from './queue/work-batches.js';
import { type OperationsStore } from './store/operations-store.js';
import { type SkillsStore } from './store/skills-store.js';

/** Hook fired when an operation reaches a terminal state (wired to webhooks in T4.3). */
export type OnOperationTerminal = (args: {
  readonly operationId: string;
  readonly skillId: string;
  /**
   * Inquilino dono do trabalho (M11) — o worker já o resolve de `job.data.workspaceId`,
   * e ele PRECISA chegar aqui. Sem este campo, todo consumidor terminal (embedding,
   * webhook) tinha de escolher um workspace por conta própria, e a única escolha
   * disponível era o legado — silenciosamente errada para todo cliente real.
   */
  readonly workspaceId: string;
  /** M9: correlation id carried from the job so the webhook hop keeps the same trace. */
  readonly traceId: string;
  readonly eventType: WebhookEventType;
  readonly state: 'ACTIVE' | 'FAILED';
}) => Promise<void>;

/**
 * Inquilino dono do job.
 *
 * Jobs enfileirados ANTES do M11 não carregam o campo — pertencem ao workspace da ponte
 * legada. Sem este fallback, um job em voo no momento do deploy morreria com o inquilino
 * indefinido.
 */
function jobWorkspace(data: { readonly workspaceId?: string }): string {
  return data.workspaceId ?? DEFAULT_WORKSPACE_ID;
}

export interface WorkerDeps {
  /**
   * Factories escopadas por inquilino (M11).
   *
   * O worker roda fora de uma requisicao: o inquilino vem do PROPRIO job
   * (`job.data.workspaceId`), nao de um contexto HTTP. Receber uma instancia pronta faria
   * todo job escrever no mesmo workspace — vazamento silencioso entre clientes.
   */
  readonly skillsStoreFor: (workspaceId: string) => SkillsStore;
  readonly operationsStoreFor: (workspaceId: string) => OperationsStore;
  /** The bucket of the skill archives. Absent, the zip comes in the job. */
  readonly archives?: SkillArchives;
  readonly logger: Logger;
  readonly onTerminal?: OnOperationTerminal;
}

/**
 * How long an operation waits for the ones accepted before it on the same skill. Covers every
 * retry of one that fails; past it, a job that was lost must not hold the skill forever.
 */
const EARLIER_OPERATION_WAIT_MS = 30_000;
const EARLIER_OPERATION_POLL_MS = 200;

/**
 * Holds an operation until the ones accepted before it on the same skill have ended. Several
 * replicas take jobs, and one that fails goes back to the queue behind the next, so without
 * this the older of two updates could be applied last and stay as the current version.
 */
async function waitForEarlierOperations(deps: WorkerDeps, workspaceId: string, operationId: string): Promise<void> {
  const store = deps.operationsStoreFor(workspaceId);
  const deadline = Date.now() + EARLIER_OPERATION_WAIT_MS;
  while (await store.hasEarlierInProgress(operationId)) {
    if (Date.now() > deadline) {
      deps.logger.error({ operation_id: operationId }, 'an earlier operation on the skill did not end, going ahead without it');
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, EARLIER_OPERATION_POLL_MS));
  }
}

/** Compose several terminal hooks into one (run sequentially, in order). */
export function composeTerminalHooks(...hooks: OnOperationTerminal[]): OnOperationTerminal {
  return async (args) => {
    for (const hook of hooks) {
      await hook(args);
    }
  };
}

function isBusinessRule(err: unknown): boolean {
  // `VersionRejectedError` is a business rule, not a transient failure: republishing `1.2.0`
  // will be refused on the tenth attempt exactly as on the first. Without this the job would
  // retry with backoff until exhausted, and the publisher would see "failed" much later,
  // without the cause.
  return err instanceof SkillAlreadyExistsError
    || err instanceof NonRetriableOperationError
    || err instanceof VersionRejectedError;
}

/**
 * Run one operation job with the M2 lifecycle: idempotent no-op if already
 * terminal; ACTIVE on success; FAILED (no retry) on a business-rule violation or
 * on the last exhausted attempt; re-throw a transient error so pg-boss retries.
 */
/**
 * A job runs outside any request, so nothing has bound its workspace yet. Opening the scope
 * here, from the workspace the job carries, is what lets the tenant-scoped pool set
 * `app.workspace_id` on the worker's connections; without it, under the RLS of migration
 * 0016, the worker could neither read the operation nor write the skill.
 */
function runOperationJob(
  deps: WorkerDeps,
  jobName: string,
  workspaceId: string,
  operationId: string,
  skillId: string,
  traceId: string,
  eventType: WebhookEventType,
  retryCount: number,
  action: () => Promise<void>,
): Promise<void> {
  return withWorkspaceScope(workspaceId, () =>
    runOperationJobInScope(deps, jobName, workspaceId, operationId, skillId, traceId, eventType, retryCount, action),
  );
}

async function runOperationJobInScope(
  deps: WorkerDeps,
  jobName: string,
  /** Inquilino dono do job — vem de `job.data.workspaceId` (M11). */
  workspaceId: string,
  operationId: string,
  skillId: string,
  traceId: string,
  eventType: WebhookEventType,
  retryCount: number,
  action: () => Promise<void>,
): Promise<void> {
  const op = await deps.operationsStoreFor(workspaceId).get(operationId);
  if (op === undefined) {
    return; // operation row gone — nothing to do
  }
  if (op.state === 'ACTIVE' || op.state === 'FAILED') {
    return; // idempotent no-op — already terminal (safe under retry)
  }

  try {
    await waitForEarlierOperations(deps, workspaceId, operationId);
    await action();
    await deps.operationsStoreFor(workspaceId).updateState(operationId, 'ACTIVE');
    deps.logger.info({ operation_id: operationId, skill_id: skillId, trace_id: traceId, state: 'ACTIVE', job: jobName }, `${jobName} done`);
    await deps.onTerminal?.({ operationId, skillId, traceId, eventType, state: 'ACTIVE', workspaceId });
  } catch (err) {
    const lastAttempt = retryCount >= MAX_SKILL_RETRY;
    if (isBusinessRule(err) || lastAttempt) {
      const message = err instanceof Error ? err.message : String(err);
      await deps.operationsStoreFor(workspaceId).updateState(operationId, 'FAILED', message);
      deps.logger.error(
        { operation_id: operationId, skill_id: skillId, trace_id: traceId, state: 'FAILED', error: message, job: jobName },
        `${jobName} failed`,
      );
      await deps.onTerminal?.({ operationId, skillId, traceId, eventType, state: 'FAILED', workspaceId });
      return; // no (further) retry
    }
    throw err; // transient — pg-boss retries with backoff
  }
}

/**
 * The zip of a job and its key in the bucket. A job enqueued before the bucket was configured
 * brings the zip itself, which is uploaded here.
 *
 * The zip is written to the database too until the release that drops the column, so the
 * previous version can still serve every skill if this one is rolled back.
 */
async function archiveOf(
  deps: WorkerDeps,
  workspaceId: string,
  data: { readonly archive_key?: string; readonly payload_b64?: string },
  contentHash: string,
): Promise<{ payload: Buffer; archiveKey?: string }> {
  if (data.archive_key !== undefined) {
    if (deps.archives === undefined) {
      throw new Error('the job refers to a file in the bucket, and this worker has none configured (LOOPSKILLS_S3_BUCKET)');
    }
    return { payload: await deps.archives.read(data.archive_key, contentHash), archiveKey: data.archive_key };
  }
  if (data.payload_b64 === undefined) throw new NonRetriableOperationError('missing_archive', 'the job carries no skill archive');
  const payload = Buffer.from(data.payload_b64, 'base64');
  if (deps.archives === undefined) return { payload };
  return { payload, archiveKey: await deps.archives.upload(workspaceId, payload, contentHash) };
}

export function createCreateSkillHandler(
  deps: WorkerDeps,
): (data: CreateSkillJobData, retryCount: number) => Promise<void> {
  return (data, retryCount) =>
    runOperationJob(deps, JOB_NAMES.CREATE_SKILL, jobWorkspace(data), data.operation_id, data.skill_id, data.trace_id, 'skill.created', retryCount, async () => {
      await deps.skillsStoreFor(jobWorkspace(data)).createWithRevision({
        skillId: data.skill_id,
        name: data.name,
        description: data.description,
        ...(data.category !== undefined ? { category: data.category } : {}),
        ...(data.execution !== undefined ? { execution: data.execution } : {}),
        ...(data.version !== undefined ? { version: data.version } : {}),
        ...(await archiveOf(deps, jobWorkspace(data), data, data.content_hash)),
        contentHash: data.content_hash,
        frontmatter: data.frontmatter,
        skillMd: data.skill_md,
      });
    });
}

export function createUpdateSkillHandler(
  deps: WorkerDeps,
): (data: UpdateSkillJobData, retryCount: number) => Promise<void> {
  return (data, retryCount) =>
    runOperationJob(deps, JOB_NAMES.UPDATE_SKILL, jobWorkspace(data), data.operation_id, data.skill_id, data.trace_id, 'skill.updated', retryCount, async () => {
      const meta: { name?: string; description?: string } = {};
      if (data.mask.includes('displayName') && data.name !== undefined) {
        meta.name = data.name;
      }
      if (data.mask.includes('description') && data.description !== undefined) {
        meta.description = data.description;
      }
      if (meta.name !== undefined || meta.description !== undefined) {
        await deps.skillsStoreFor(jobWorkspace(data)).updateMetadata(data.skill_id, meta);
      }
      // `skillMd` ao lado de `zippedFilesystem`: a rota já converteu o `SKILL.md` avulso em zip
      // antes de enfileirar, então o job é idêntico — só o NOME do campo na máscara difere.
      // Ignorá-lo aqui faria o PATCH responder 202 e não aplicar nada, que foi o defeito medido:
      // a fronteira aceitava e a revisão não mudava, sem erro em lugar nenhum.
      if (
        (data.mask.includes('zippedFilesystem') || data.mask.includes('skillMd')) &&
        (data.archive_key !== undefined || data.payload_b64 !== undefined) &&
        data.content_hash !== undefined &&
        data.frontmatter !== undefined
      ) {
        await deps.skillsStoreFor(jobWorkspace(data)).addRevision(data.skill_id, {
          ...(await archiveOf(deps, jobWorkspace(data), data, data.content_hash)),
          contentHash: data.content_hash,
          frontmatter: data.frontmatter,
          skillMd: data.skill_md ?? '',
          // Segundo elo: enfileirar a versão não basta — descartá-la AQUI produzia o mesmo
          // sintoma, com a rota já correta. `versionsOf` só lista revisões com versão, então
          // uma coluna nula faz o canal não ter para onde apontar, sem erro algum.
          ...(data.version !== undefined ? { version: data.version } : {}),
          ...(data.category !== undefined ? { category: data.category } : {}),
          ...(data.execution !== undefined ? { execution: data.execution } : {}),
        });
      }
    });
}

export function createDeleteSkillHandler(
  deps: WorkerDeps,
): (data: DeleteSkillJobData, retryCount: number) => Promise<void> {
  return (data, retryCount) =>
    runOperationJob(deps, JOB_NAMES.DELETE_SKILL, jobWorkspace(data), data.operation_id, data.skill_id, data.trace_id, 'skill.deleted', retryCount, async () => {
      // Idempotent: softDelete returning false (already deleted) is success.
      await deps.skillsStoreFor(jobWorkspace(data)).softDelete(data.skill_id, new Date(data.reserved_until));
    });
}

export interface RegisterWorkerDeps {
  readonly queue: PgBoss;
  readonly createHandler: (data: CreateSkillJobData, retryCount: number) => Promise<void>;
  readonly updateHandler: (data: UpdateSkillJobData, retryCount: number) => Promise<void>;
  readonly deleteHandler: (data: DeleteSkillJobData, retryCount: number) => Promise<void>;
  /**
   * How often an idle consumer polls for new jobs, in seconds. Defaults to the production
   * cadence; integration tests pass pg-boss's floor (0.5) so each queue hop waits less.
   */
  readonly pollingIntervalSeconds?: number;
}

/**
 * Publishes handled at the same time by one replica. Each holds a package in memory, up to
 * 35 MB, and one database connection.
 */
const OPERATION_BATCH_SIZE = 4;

/** Registers the create, update and delete consumers. Returns the step that stops them. */
export function registerWorker(deps: RegisterWorkerDeps): () => Promise<void> {
  const options = {
    pollingIntervalSeconds: deps.pollingIntervalSeconds ?? 1,
    batchSize: OPERATION_BATCH_SIZE,
    // Two updates of one skill must land in the order they were accepted.
    orderKey: (data: { readonly workspaceId?: string; readonly skill_id: string }): string =>
      `${jobWorkspace(data)}/${data.skill_id}`,
  };
  const stops = [
    workBatches<CreateSkillJobData>(deps.queue, JOB_NAMES.CREATE_SKILL, options, deps.createHandler),
    workBatches<UpdateSkillJobData>(deps.queue, JOB_NAMES.UPDATE_SKILL, options, deps.updateHandler),
    workBatches<DeleteSkillJobData>(deps.queue, JOB_NAMES.DELETE_SKILL, options, deps.deleteHandler),
  ];
  return async () => {
    await Promise.all(stops.map((stop) => stop()));
  };
}
