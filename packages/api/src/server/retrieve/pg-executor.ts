import { type QueryExecutor } from 'loopscale-skills';
import { type Pool } from 'pg';

/** Wrap a pg Pool as the core `QueryExecutor` port (DIP boundary). */
export function createPgExecutor(pool: Pool): QueryExecutor {
  return {
    async query<T>(sql: string, params: readonly unknown[], settings: Readonly<Record<string, string>> = {}): Promise<T[]> {
      const entries = Object.entries(settings);
      if (entries.length === 0) return (await pool.query(sql, params as unknown[])).rows as T[];

      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `SELECT ${entries.map((_, i) => `set_config($${String(2 * i + 1)}, $${String(2 * i + 2)}, true)`).join(', ')}`,
          entries.flat(),
        );
        const { rows } = await client.query(sql, params as unknown[]);
        await client.query('COMMIT');
        return rows as T[];
      } catch (err) {
        // The error of the query is the one to report. A failed ROLLBACK means the connection is gone.
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },
  };
}
