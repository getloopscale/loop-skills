import { inArray } from 'drizzle-orm';
import { embeddingBacklog } from 'loopscale-skills/db';
import type PgBoss from 'pg-boss';

import { type Db } from '../db.js';
import { type Logger } from '../logger.js';
import {
  type EmbedSkillJobData,
  EMBED_SKILL_SEND_OPTIONS,
  EMBED_SKILL_SINGLETON_SECONDS,
  JOB_NAMES,
} from '../queue/queue.js';

const BATCH_SIZE = 500;
/** Below the default, so a skill just published does not wait behind the whole list. */
const BACKLOG_PRIORITY = -1;

/**
 * Enqueues one embed job per revision left in `embedding_backlog` and empties the table.
 *
 * `db` must be the raw pool, not the workspace-scoped one: the table is outside row-level
 * security and spans workspaces. Rows are locked while their jobs are sent, so two replicas
 * running together split the work, and a crash before the commit leaves the rows for the next
 * run. A job sent twice is harmless: the vector is written once per revision and model.
 */
export async function drainEmbeddingBacklog(deps: {
  readonly db: Db;
  readonly queue: PgBoss;
  readonly logger: Logger;
}): Promise<number> {
  let enqueued = 0;
  for (;;) {
    const batch = await deps.db.transaction(async (tx) => {
      const rows = await tx.select().from(embeddingBacklog).limit(BATCH_SIZE).for('update', { skipLocked: true });
      if (rows.length === 0) return 0;
      await deps.queue.insert(
        rows.map((row) => {
          const data: EmbedSkillJobData = {
            workspaceId: row.workspaceId,
            skill_id: row.skillId,
            revision_id: row.revisionId,
          };
          return {
            name: JOB_NAMES.EMBED_SKILL,
            data,
            ...EMBED_SKILL_SEND_OPTIONS,
            priority: BACKLOG_PRIORITY,
            singletonKey: row.revisionId,
            singletonSeconds: EMBED_SKILL_SINGLETON_SECONDS,
          };
        }),
      );
      await tx.delete(embeddingBacklog).where(
        inArray(
          embeddingBacklog.revisionId,
          rows.map((row) => row.revisionId),
        ),
      );
      return rows.length;
    });
    if (batch === 0) break;
    enqueued += batch;
  }
  if (enqueued > 0) {
    deps.logger.info({ revisions: enqueued }, 'embedding backlog enqueued');
  }
  return enqueued;
}
