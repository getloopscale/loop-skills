import { createHash } from 'node:crypto';

import { createId } from '@paralleldrive/cuid2';
import { withWorkspaceScope } from 'loopscale-skills';
import { skillRevisions, skills, storedArchives } from 'loopscale-skills/db';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';

import { type Db } from '../db.js';
import { type Logger } from '../logger.js';

import { type ArchiveStorage } from './archive-storage.js';

/**
 * How long an uploaded file waits for the version that will use it. Longer than every retry of
 * the job that carries its key.
 */
const UNUSED_FILE_HOURS = 24;
const DOWNLOAD_SECONDS = 300;
const SWEEP_BATCH = 500;
/** Archives copied at the same time. Each is held in memory, up to 35 MB. */
const COPY_CONCURRENCY = 4;

export interface SkillArchives {
  /** Stores the zip and returns its key. Unless a version uses the key, the file expires. */
  upload(workspaceId: string, zip: Buffer, sha256: string): Promise<string>;
  /** Reads the zip back and refuses bytes that do not match `sha256`. */
  read(key: string, sha256: string): Promise<Buffer>;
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

function assertHash(zip: Buffer, expected: string): void {
  const actual = createHash('sha256').update(zip).digest('hex');
  if (actual !== expected) throw new ArchiveIntegrityError(expected, actual);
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
        VALUES (${key}, ${workspaceId}, now() + ${UNUSED_FILE_HOURS} * interval '1 hour')
      `);
      await storage.put(key, zip, sha256);
      return key;
    },

    async read(key, sha256) {
      const zip = await storage.get(key);
      assertHash(zip, sha256);
      return zip;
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

export interface CopyArchivesDeps {
  /** Raw pool, for `archive_backlog`, which sits outside row-level security. */
  readonly db: Db;
  /** Tenant-scoped pool, for the versions themselves. */
  readonly scopedDb: Db;
  readonly archives: SkillArchives;
  readonly logger: Logger;
}

/**
 * Copies to the bucket the archives that are only in the database: those published before it
 * was configured, and those a replica of the previous version writes during an upgrade.
 * Returns how many versions it moved. One that fails is logged and stays for the next run.
 */
export async function copyArchivesToStorage(deps: CopyArchivesDeps): Promise<number> {
  const copyOne = async (workspaceId: string, revisionId: string): Promise<boolean> => {
    const own = and(eq(skillRevisions.workspaceId, workspaceId), eq(skillRevisions.revisionId, revisionId));
    const [revision] = await deps.scopedDb
      .select({ payload: skillRevisions.payload, contentHash: skillRevisions.contentHash })
      .from(skillRevisions)
      .where(and(own, isNull(skillRevisions.archiveKey)));
    if (revision === undefined) return false;
    assertHash(revision.payload, revision.contentHash);
    const archiveKey = await deps.archives.upload(workspaceId, revision.payload, revision.contentHash);

    return deps.scopedDb.transaction(async (tx) => {
      // The lock keeps the skill from being deleted between this check and the update, which
      // would leave a file on a deleted skill.
      const live = await tx
        .select({ skillId: skills.skillId })
        .from(skills)
        .innerJoin(skillRevisions, and(eq(skillRevisions.workspaceId, skills.workspaceId), eq(skillRevisions.skillId, skills.skillId)))
        .where(and(own, isNull(skills.deletedAt)))
        .for('share', { of: skills });
      if (live.length === 0) return false;
      await tx.update(skillRevisions).set({ archiveKey }).where(own);
      return true;
    });
  };

  let copied = 0;
  let after = '';
  for (;;) {
    const { rows } = await deps.db.execute<{ revision_id: string; workspace_id: string }>(sql`
      SELECT revision_id, workspace_id FROM archive_backlog
       WHERE revision_id > ${after} ORDER BY revision_id LIMIT ${COPY_CONCURRENCY}
    `);
    const last = rows.at(-1);
    if (last === undefined) return copied;
    after = last.revision_id;

    const results = await Promise.all(
      rows.map(async (row) => {
        try {
          const moved = await withWorkspaceScope(row.workspace_id, () => copyOne(row.workspace_id, row.revision_id));
          await deps.db.execute(sql`DELETE FROM archive_backlog WHERE revision_id = ${row.revision_id}`);
          return moved;
        } catch (err) {
          deps.logger.error(
            { workspace_id: row.workspace_id, revision_id: row.revision_id, error: err instanceof Error ? err.message : String(err) },
            'archive not copied to the storage, it is retried on the next run',
          );
          return false;
        }
      }),
    );
    copied += results.filter(Boolean).length;
  }
}
