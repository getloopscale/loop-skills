import { createId } from '@paralleldrive/cuid2';
import { assertEmbeddingDim, DEFAULT_WORKSPACE_ID, type EmbeddingProvider, withWorkspaceScope } from 'loopscale-skills';
import { embeddingBacklog } from 'loopscale-skills/db';
import type PgBoss from 'pg-boss';

import { type Db } from '../db.js';
import { type Logger } from '../logger.js';
import {
  type EmbedSkillJobData,
  EMBED_SKILL_DLQ_QUEUE_NAME,
  EMBED_SKILL_SEND_OPTIONS,
  EMBED_SKILL_SINGLETON_SECONDS,
  JOB_NAMES,
} from '../queue/queue.js';
import { workBatches } from '../queue/work-batches.js';
import { type EmbeddingsStore, embedSourceText } from '../store/embeddings-store.js';
import { type OnOperationTerminal } from '../worker.js';

export interface EmbedWorkerDeps {
  /**
   * Fábrica POR INQUILINO, não uma instância pronta.
   *
   * Receber um store já construído obrigava o ponto de montagem a escolher um workspace
   * no boot — e a escolha era `DEFAULT_WORKSPACE_ID`. Para uma skill de qualquer outro
   * cliente a consulta não achava nada e o enfileirador retornava em silêncio: sem job,
   * sem log, sem erro. Medido no ar: 1 embedding para 8 skills.
   */
  readonly embeddingsStoreFor: (workspaceId: string) => EmbeddingsStore;
  readonly embedder: EmbeddingProvider;
  readonly logger: Logger;
}

export type EmbedSkillHandler = (data: EmbedSkillJobData) => Promise<void>;

/**
 * Embed the skill's CURRENT revision: resolve source text (name + description +
 * SKILL.md body), generate the vector, guard the dimension (fail-fast — never
 * write a corrupt vector), and idempotently upsert it. A skill that was deleted
 * or has no revision is a no-op (nothing to index).
 */
export function createEmbedSkillHandler(deps: EmbedWorkerDeps): EmbedSkillHandler {
  // The workspace comes from the job: a worker has no request to take it from, and the
  // scoped pool refuses any statement outside a scope. A job without one was enqueued
  // before jobs carried it and belongs to the legacy workspace.
  return (data) => {
    const workspaceId = data.workspaceId ?? DEFAULT_WORKSPACE_ID;
    return withWorkspaceScope(workspaceId, () => embedRevision(deps, workspaceId, data));
  };
}

async function embedRevision(
  deps: EmbedWorkerDeps,
  workspaceId: string,
  data: EmbedSkillJobData,
): Promise<void> {
  const store = deps.embeddingsStoreFor(workspaceId);
  const source = await store.getEmbedSourceByRevision(data.revision_id);
  if (source === undefined) {
    return; // revision/skill gone / soft-deleted — nothing to embed
  }
  const vector = await deps.embedder.embed(embedSourceText(source));
  assertEmbeddingDim(vector); // fail-fast: a provider that diverges throws, no write

  await store.upsert({
    id: `emb_${createId()}`,
    revisionId: source.revisionId,
    skillId: source.skillId,
    provider: deps.embedder.provider,
    model: deps.embedder.model,
    dimensions: vector.length,
    vector,
  });
  deps.logger.info(
    { skill_id: data.skill_id, revision_id: source.revisionId, provider: deps.embedder.provider },
    'skill embedded',
  );
}

/**
 * Build the `onTerminal` hook that enqueues an embed job when a skill is created
 * or updated successfully. Deletes and failures are skipped (nothing to index).
 * The current revision is captured AT ENQUEUE TIME and the job is singleton-keyed
 * by `revision_id`, so (a) each revision is embedded exactly once even under
 * retries/double-fire, and (b) an update never dedups its NEW revision against
 * the previous one (every revision gets indexed — closes the dedup-skips-revision gap).
 */
export function createEmbedEnqueuer(deps: {
  queue: PgBoss;
  embeddingsStoreFor: (workspaceId: string) => EmbeddingsStore;
  logger: Logger;
}): OnOperationTerminal {
  return async ({ skillId, eventType, state, workspaceId }) => {
    if (state !== 'ACTIVE' || eventType === 'skill.deleted') {
      return;
    }
    const source = await deps.embeddingsStoreFor(workspaceId).getEmbedSourceBySkill(skillId);
    if (source === undefined) {
      return; // no current revision to embed
    }
    // O inquilino viaja NO JOB: o worker não tem contexto de requisição para redescobri-lo.
    const jobData: EmbedSkillJobData = { workspaceId, skill_id: skillId, revision_id: source.revisionId };
    await deps.queue.send(JOB_NAMES.EMBED_SKILL, jobData, {
      ...EMBED_SKILL_SEND_OPTIONS,
      singletonKey: source.revisionId,
      singletonSeconds: EMBED_SKILL_SINGLETON_SECONDS,
    });
  };
}

/** Embeddings requested at the same time by one replica. Most of each is the provider's latency. */
const EMBED_BATCH_SIZE = 20;

export interface RegisterEmbedWorkerDeps {
  readonly queue: PgBoss;
  readonly handler: EmbedSkillHandler;
  /** Raw pool, for `embedding_backlog`, which sits outside row-level security. */
  readonly db: Db;
  readonly logger: Logger;
  /**
   * How often an idle consumer polls for new jobs, in seconds. Defaults to the production
   * cadence; integration tests pass pg-boss's floor (0.5) so each queue hop waits less.
   */
  readonly pollingIntervalSeconds?: number;
}

/**
 * Registers the embed_skill consumer and its dead-letter consumer. A skill whose embedding ran
 * out of retries goes back to `embedding_backlog`, so it gets its vector once the provider
 * recovers from an outage longer than the retries.
 */
export async function registerEmbedWorker(deps: RegisterEmbedWorkerDeps): Promise<() => Promise<void>> {
  const pollingIntervalSeconds = deps.pollingIntervalSeconds ?? 1;
  const deadLetterPollingIntervalSeconds = deps.pollingIntervalSeconds ?? 2;
  const stop = workBatches<EmbedSkillJobData>(
    deps.queue,
    JOB_NAMES.EMBED_SKILL,
    { pollingIntervalSeconds, batchSize: EMBED_BATCH_SIZE },
    (data) => deps.handler(data),
  );
  await deps.queue.work<EmbedSkillJobData>(
    EMBED_SKILL_DLQ_QUEUE_NAME,
    { pollingIntervalSeconds: deadLetterPollingIntervalSeconds },
    async (jobs) => {
      for (const { data } of jobs) {
        deps.logger.error({ skill_id: data.skill_id }, 'skill not embedded after every retry, it is tried again later');
        await deps.db
          .insert(embeddingBacklog)
          .values({ revisionId: data.revision_id, workspaceId: data.workspaceId ?? DEFAULT_WORKSPACE_ID, skillId: data.skill_id })
          .onConflictDoNothing();
      }
    },
  );
  return stop;
}
