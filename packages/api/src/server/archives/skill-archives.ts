import { createHash } from 'node:crypto';

import { createId } from '@paralleldrive/cuid2';
import { storedArchives } from 'loopscale-skills/db';
import { inArray, sql } from 'drizzle-orm';

import { type Db } from '../db.js';

import { type ArchiveStorage } from './archive-storage.js';

/**
 * How long an uploaded file waits for the version that will use it. pg-boss keeps a job that no
 * worker takes for 14 days, and the file has to outlive it.
 */
const UNUSED_FILE_DAYS = 15;
const DOWNLOAD_SECONDS = 300;
const SWEEP_BATCH = 500;

export interface SkillArchives {
  /** Stores the zip and returns its key. Unless a version uses the key, the file expires. */
  upload(workspaceId: string, zip: Buffer, sha256: string): Promise<string>;
  /** Rejects when the file is missing or its bytes do not match `sha256`. */
  verify(key: string, sha256: string): Promise<void>;
  downloadUrl(key: string, revisionId: string): Promise<string>;
  /** Deletes the files no version uses. Returns how many. */
  sweep(): Promise<number>;
}

export class ArchiveIntegrityError extends Error {
  constructor(expected: string, actual: string) {
    super(`archive does not match its hash: expected ${expected}, got ${actual}`);
    this.name = 'ArchiveIntegrityError';
  }
}

/** `db` is the raw pool: `stored_archives` sits outside row-level security (migration 0023). */
export function createSkillArchives(db: Db, storage: ArchiveStorage): SkillArchives {
  return {
    async upload(workspaceId, zip, sha256) {
      const key = `archives/${encodeURIComponent(workspaceId)}/${createId()}.zip`;
      // Registered before the upload: a crash between the two leaves a row that expires, and
      // the opposite order would leave a file that nothing knows about.
      await db.execute(sql`
        INSERT INTO stored_archives (object_key, workspace_id, delete_after)
        VALUES (${key}, ${workspaceId}, now() + ${UNUSED_FILE_DAYS} * interval '1 day')
      `);
      await storage.put(key, zip, sha256);
      return key;
    },

    async verify(key, sha256) {
      const actual = createHash('sha256').update(await storage.get(key)).digest('hex');
      if (actual !== sha256) throw new ArchiveIntegrityError(sha256, actual);
    },

    downloadUrl: (key, revisionId) => storage.signedUrl(key, `${revisionId}.zip`, DOWNLOAD_SECONDS),

    async sweep() {
      let removed = 0;
      for (;;) {
        // Marked in a transaction of its own. From then on no version can start using the file,
        // and a sweep that dies here is finished by the next one.
        const { rows } = await db.execute<{ object_key: string }>(sql`
          UPDATE stored_archives SET deleting = true WHERE object_key IN (
            SELECT object_key FROM stored_archives
             WHERE delete_after < now()
             ORDER BY delete_after
             LIMIT ${SWEEP_BATCH}
             FOR UPDATE SKIP LOCKED
          ) RETURNING object_key
        `);
        if (rows.length === 0) return removed;
        const keys = rows.map((r) => r.object_key);
        await storage.remove(keys);
        await db.delete(storedArchives).where(inArray(storedArchives.objectKey, keys));
        removed += keys.length;
        if (keys.length < SWEEP_BATCH) return removed;
      }
    },
  };
}
