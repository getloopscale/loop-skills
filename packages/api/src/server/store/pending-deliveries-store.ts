import { sql } from 'drizzle-orm';

import { type Db } from '../db.js';

export interface PendingDelivery {
  readonly deliveryId: string;
  readonly workspaceId: string;
}

export interface PendingDeliveriesStore {
  /**
   * Takes up to `limit` overdue deliveries of any workspace, oldest first: recorded before
   * `recordedBefore` and never enqueued, or enqueued before `enqueuedBefore` and never settled.
   * A delivery taken counts as enqueued now, so concurrent callers get disjoint sets and one
   * that is lost again comes back after the longer period.
   */
  claimOverdue(recordedBefore: Date, enqueuedBefore: Date, limit: number): Promise<PendingDelivery[]>;
  /** Runs `fn` unless another process is running it. Resolves to `undefined` when it is. */
  runExclusively<T>(fn: () => Promise<T>): Promise<T | undefined>;
}

/** The same in every process that sweeps this database. The migrations hold 4_872_119 and 4_872_121. */
const SWEEP_LOCK_ID = 4_872_120;

/** `db` is the raw pool: the table spans workspaces and sits outside row-level security. */
export function createPendingDeliveriesStore(db: Db): PendingDeliveriesStore {
  return {
    async claimOverdue(recordedBefore, enqueuedBefore, limit) {
      const { rows } = await db.execute<{ deliveryId: string; workspaceId: string }>(sql`
        UPDATE webhook_pending_deliveries
           SET enqueued_at = now()
         WHERE delivery_id IN (
           SELECT delivery_id FROM webhook_pending_deliveries
            WHERE (enqueued_at IS NULL AND create_time < ${recordedBefore.toISOString()})
               OR enqueued_at < ${enqueuedBefore.toISOString()}
            ORDER BY coalesce(enqueued_at, create_time)
            LIMIT ${limit}
            FOR UPDATE SKIP LOCKED
         )
        RETURNING delivery_id AS "deliveryId", workspace_id AS "workspaceId"
      `);
      return rows;
    },

    runExclusively(fn) {
      // A transaction lock and not a session one: it is released with its transaction, even
      // when the process dies, and it holds behind a pooler in transaction mode.
      return db.transaction(async (tx) => {
        const { rows } = await tx.execute<{ locked: boolean }>(
          sql`SELECT pg_try_advisory_xact_lock(${SWEEP_LOCK_ID}) AS locked`,
        );
        return rows[0]?.locked === true ? fn() : undefined;
      });
    },
  };
}
