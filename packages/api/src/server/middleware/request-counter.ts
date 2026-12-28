import { sql } from 'drizzle-orm';

import { type Db } from '../db.js';

export interface CounterReading {
  /** Requests in the current window, this one included. */
  readonly count: number;
  /** Time left until the window ends. */
  readonly resetsInMs: number;
}

export interface RequestCounter {
  /** Counts one request against `bucketKey` and reports the window it falls in. */
  hit(bucketKey: string, limit: number, windowMs: number): Promise<CounterReading>;
}

/** Above this many remembered buckets, the expired ones are dropped. */
const REMEMBERED_BUCKETS = 10_000;

/**
 * Fixed-window counter shared by every replica through PostgreSQL.
 *
 * Counting in each process let a client spend the limit once per replica (#224). The database
 * clock defines the window, so replicas with skewed clocks agree on it.
 *
 * Once a bucket is over its limit, the replica answers from memory until the window ends. The
 * client that abuses the service is the one that sends the most requests, and without this each
 * refusal would cost a write on the same row and a connection the other clients need.
 */
export function createPgRequestCounter(db: Db, now: () => number = Date.now): RequestCounter {
  const exhausted = new Map<string, { readonly count: number; readonly until: number }>();

  return {
    async hit(bucketKey, limit, windowMs) {
      const t = now();
      const known = exhausted.get(bucketKey);
      if (known !== undefined && t < known.until) {
        return { count: known.count, resetsInMs: known.until - t };
      }

      const { rows } = await db.execute<{ count: number; resets_in_ms: number }>(sql`
        INSERT INTO request_counters AS c (bucket_key, count, resets_at)
        VALUES (${bucketKey}, 1, now() + ${windowMs} * interval '1 millisecond')
        ON CONFLICT (bucket_key) DO UPDATE SET
          count     = CASE WHEN c.resets_at <= now() THEN 1 ELSE c.count + 1 END,
          resets_at = CASE WHEN c.resets_at <= now() THEN EXCLUDED.resets_at ELSE c.resets_at END
        RETURNING count, greatest(0, extract(epoch FROM resets_at - now()) * 1000)::float8 AS resets_in_ms
      `);
      const row = rows[0];
      if (row === undefined) throw new Error('request counter returned no row');

      if (row.count > limit) {
        if (exhausted.size >= REMEMBERED_BUCKETS) {
          for (const [key, entry] of exhausted) if (t >= entry.until) exhausted.delete(key);
        }
        exhausted.set(bucketKey, { count: row.count, until: t + row.resets_in_ms });
      } else {
        exhausted.delete(bucketKey);
      }
      return { count: row.count, resetsInMs: row.resets_in_ms };
    },
  };
}

/** Removes the counters whose window ended. Returns how many. */
export async function purgeExpiredCounters(db: Db): Promise<number> {
  const result = await db.execute(sql`DELETE FROM request_counters WHERE resets_at < now()`);
  return result.rowCount ?? 0;
}
