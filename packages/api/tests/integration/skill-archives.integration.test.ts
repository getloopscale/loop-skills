import { createHash } from 'node:crypto';

import { type Principal, tenantScopedPool, withWorkspaceScope } from 'loopscale-skills';
import { type Pool } from 'pg';
import type PgBoss from 'pg-boss';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';

import { createApp } from '../../src/server/app.js';
import { type ArchiveStorage } from '../../src/server/archives/archive-storage.js';
import { copyArchivesToStorage, createSkillArchives } from '../../src/server/archives/skill-archives.js';
import { createDb } from '../../src/server/db.js';
import { createNoopLogger } from '../../src/server/logger.js';
import { type CreateSkillJobData, JOB_NAMES } from '../../src/server/queue/queue.js';
import { createSkillsStore } from '../../src/server/store/skills-store.js';
import { buildWorkerHandlers } from '../../src/server/wiring.js';

import { startBoss } from './_helpers/boss.js';
import { closePool, getPool, truncateAll } from './_helpers/db.js';
import { describeIntegration } from './_helpers/env.js';
import { rlsBoundPool } from './_helpers/rls.js';
import { startStorage, type TestStorage } from './_helpers/storage.js';
import { buildZipBase64, skillMd } from './_helpers/zip.js';

/**
 * Skill archives in the bucket, over HTTP, on PostgreSQL under row-level security and on a
 * server that speaks S3. The jobs are taken from the queue and run by the test, so each case
 * can look at them and choose when, or whether, they run.
 */
const WORKSPACE = 'ws_archives';
const principal: Principal = { workspaceId: WORKSPACE, userId: 'u', role: 'admin', scopes: ['skills:read', 'skills:write', 'skills:admin'] };
const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

describeIntegration('skill archives in the bucket', () => {
  let pool: Pool;
  let boss: PgBoss;
  let bucket: TestStorage;

  beforeAll(async () => {
    pool = await rlsBoundPool();
    boss = await startBoss({ schema: 'pgboss_archives' });
    bucket = await startStorage('archives');
  }, 60_000);
  beforeEach(async () => {
    await truncateAll();
    await boss.clearStorage();
    await bucket.storage.remove(await bucket.keys());
  });
  afterAll(async () => {
    await boss.stop();
    await getPool().query('DROP SCHEMA IF EXISTS pgboss_archives CASCADE');
    await pool.end();
    await closePool();
  });

  const appWith = (archiveStorage?: ArchiveStorage) =>
    createApp({
      pool,
      queue: boss,
      logger: createNoopLogger(),
      reservationHours: 1,
      authVerifier: { resolvePrincipal: () => Promise.resolve(principal) },
      ...(archiveStorage !== undefined ? { archiveStorage } : {}),
    });
  const archivesOn = (storage: ArchiveStorage) => createSkillArchives(createDb(pool), storage);
  const handlersOn = (storage?: ArchiveStorage) =>
    buildWorkerHandlers(pool, createNoopLogger(), undefined, storage === undefined ? undefined : archivesOn(storage));
  const request = (path: string, init: RequestInit = {}, app = appWith(bucket.storage)) =>
    app.request(path, { ...init, headers: { 'content-type': 'application/json', authorization: 'Bearer t' } });

  /** Asks for the publish and returns the job it enqueued, which has not run. */
  const enqueuePublish = async (skillId: string, app = appWith(bucket.storage)): Promise<{ job: CreateSkillJobData; zip: Buffer }> => {
    const zippedFilesystem = await buildZipBase64([{ path: 'SKILL.md', content: skillMd(skillId) }]);
    const res = await request('/v1/skills', { method: 'POST', body: JSON.stringify({ skill_id: skillId, zippedFilesystem }) }, app);
    expect(res.status, await res.clone().text()).toBe(202);
    const [job] = await boss.fetch<CreateSkillJobData>(JOB_NAMES.CREATE_SKILL);
    if (job === undefined) throw new Error('no job was enqueued');
    return { job: job.data, zip: Buffer.from(zippedFilesystem, 'base64') };
  };
  const operationState = async (job: CreateSkillJobData): Promise<unknown> =>
    (await getPool().query<{ state: string }>('SELECT state FROM operations WHERE operation_id = $1', [job.operation_id])).rows[0]?.state;
  const revisions = async (skillId: string) =>
    (await getPool().query<{ revision_id: string; archive_key: string | null }>(
      'SELECT revision_id, archive_key FROM skill_revisions WHERE skill_id = $1', [skillId],
    )).rows;
  const payloadOf = async (skillId: string, app = appWith(bucket.storage)): Promise<Response> => {
    const [revision] = await revisions(skillId);
    return request(`/v1/skills/${skillId}/revisions/${revision?.revision_id ?? '?'}/payload`, {}, app);
  };
  const expireUnused = () => getPool().query("UPDATE stored_archives SET delete_after = now() - interval '1 second' WHERE delete_after IS NOT NULL");

  it('the job carries the key of the file, and its content for a worker of the previous version', async () => {
    const { job, zip } = await enqueuePublish('by-reference');

    expect(await bucket.keys()).toEqual([job.archive_key]);
    // 0.19.0 reads `payload_b64` only. Without it, that worker drops an update and calls it done.
    expect(Buffer.from(job.payload_b64 ?? '', 'base64').equals(zip)).toBe(true);
  });

  it('a version is downloaded from a signed address, byte for byte', async () => {
    const { job, zip } = await enqueuePublish('signed');
    await handlersOn(bucket.storage).createHandler(job, 0);

    const res = await payloadOf('signed');
    expect(res.status).toBe(302);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const address = res.headers.get('location') ?? '';
    const file = Buffer.from(await (await fetch(address)).arrayBuffer());

    expect(sha256(file)).toBe(res.headers.get('x-content-hash'));
    expect(file.equals(zip)).toBe(true);
    // The signature is what opens it.
    expect((await fetch(address.split('?')[0] ?? '')).status).toBe(403);
  });

  it('a file changed in the bucket never becomes a version', async () => {
    const { job } = await enqueuePublish('tampered');
    const other = Buffer.from('another file');
    await bucket.storage.put(job.archive_key ?? '', other, sha256(other));

    await expect(handlersOn(bucket.storage).createHandler(job, 0)).rejects.toThrow('does not match its hash');

    expect(await revisions('tampered')).toEqual([]);
  });

  it('versions published before the bucket stay installable, during the copy and after it', async () => {
    const { job, zip } = await enqueuePublish('older', appWith());
    await handlersOn().createHandler(job, 0);
    expect(await revisions('older')).toMatchObject([{ archive_key: null }]);

    const before = await payloadOf('older');
    expect(before.status).toBe(200);
    expect(Buffer.from(await before.arrayBuffer()).equals(zip)).toBe(true);

    const deps = { db: createDb(pool), scopedDb: createDb(tenantScopedPool(pool)), archives: archivesOn(bucket.storage), logger: createNoopLogger() };
    expect(await copyArchivesToStorage(deps)).toBe(1);
    expect(await copyArchivesToStorage(deps)).toBe(0);

    const after = await payloadOf('older');
    expect(after.status).toBe(302);
    const file = Buffer.from(await (await fetch(after.headers.get('location') ?? '')).arrayBuffer());
    expect(file.equals(zip)).toBe(true);
  });

  it('a job enqueued before the bucket was configured still publishes, to the bucket', async () => {
    const { job } = await enqueuePublish('in-flight', appWith());
    expect(job.payload_b64).toBeDefined();

    await handlersOn(bucket.storage).createHandler(job, 0);

    expect(await operationState(job)).toBe('ACTIVE');
    expect((await payloadOf('in-flight')).status).toBe(302);
  });

  it('deleting a skill deletes the files of every version, and no other', async () => {
    for (const id of ['doomed', 'kept']) await handlersOn(bucket.storage).createHandler((await enqueuePublish(id)).job, 0);
    const zippedFilesystem = await buildZipBase64([{ path: 'SKILL.md', content: skillMd('doomed', 'second version') }]);
    await request('/v1/skills/doomed?updateMask=zippedFilesystem', { method: 'PATCH', body: JSON.stringify({ zippedFilesystem }) });
    const [update] = await boss.fetch<Parameters<ReturnType<typeof handlersOn>['updateHandler']>[0]>(JOB_NAMES.UPDATE_SKILL);
    if (update === undefined) throw new Error('no update was enqueued');
    await handlersOn(bucket.storage).updateHandler(update.data, 0);
    expect(await bucket.keys()).toHaveLength(3);

    await withWorkspaceScope(WORKSPACE, () =>
      createSkillsStore(createDb(tenantScopedPool(pool)), WORKSPACE).softDelete('doomed', new Date(Date.now() + 60_000)),
    );
    await archivesOn(bucket.storage).sweep();

    expect(await bucket.keys()).toEqual((await revisions('kept')).map((r) => r.archive_key));
  });

  it('a publish that never commits leaves no version, and its file expires', async () => {
    const { job } = await enqueuePublish('abandoned');
    await archivesOn(bucket.storage).sweep();
    expect(await bucket.keys(), 'a file waiting for its job is kept').toEqual([job.archive_key]);

    await expireUnused();
    expect(await archivesOn(bucket.storage).sweep()).toBe(1);
    expect(await bucket.keys()).toEqual([]);

    // The job arrives after its file is gone: it fails, and no version is recorded without one.
    await expect(handlersOn(bucket.storage).createHandler(job, 0)).rejects.toThrow();
    expect(await revisions('abandoned')).toEqual([]);
  });

  it('a file waits for its job for as long as the queue keeps the job', async () => {
    const { job } = await enqueuePublish('slow-queue');
    const { rows } = await getPool().query<{ outlives: boolean }>(
      `SELECT a.delete_after > j.keep_until AS outlives
         FROM stored_archives a, pgboss_archives.job j
        WHERE a.object_key = $1 AND j.data->>'archive_key' = $1`,
      [job.archive_key],
    );
    expect(rows).toEqual([{ outlives: true }]);
  });

  const storedInDatabase = async (count: number): Promise<void> => {
    for (let n = 0; n < count; n++) {
      await handlersOn().createHandler((await enqueuePublish(`older-${n}`, appWith())).job, 0);
    }
  };
  const copyDeps = (storage: ArchiveStorage) => ({
    db: createDb(pool), scopedDb: createDb(tenantScopedPool(pool)), archives: archivesOn(storage), logger: createNoopLogger(),
  });

  it('replicas copying at the same time upload each older version once', async () => {
    await storedInDatabase(9);
    let uploads = 0;
    const counting: ArchiveStorage = { ...bucket.storage, put: (...args) => { uploads += 1; return bucket.storage.put(...args); } };

    const copied = await Promise.all([1, 2, 3].map(() => copyArchivesToStorage(copyDeps(counting))));

    expect(copied.reduce((a, b) => a + b, 0)).toBe(9);
    expect(uploads).toBe(9);
  });

  it('copying stops between files when the worker shuts down', async () => {
    await storedInDatabase(9);
    const shutdown = new AbortController();
    const stopping: ArchiveStorage = { ...bucket.storage, put: (...args) => { shutdown.abort(); return bucket.storage.put(...args); } };

    const copied = await copyArchivesToStorage({ ...copyDeps(stopping), signal: shutdown.signal });

    expect(copied).toBeLessThan(9);
    expect(await copyArchivesToStorage(copyDeps(bucket.storage))).toBe(9 - copied);
  });

  it('an update that arrives after the delete adds no version and keeps no file', async () => {
    await handlersOn(bucket.storage).createHandler((await enqueuePublish('gone')).job, 0);
    const store = createSkillsStore(createDb(tenantScopedPool(pool)), WORKSPACE);
    const zip = Buffer.from('late');
    const archiveKey = await archivesOn(bucket.storage).upload(WORKSPACE, zip, sha256(zip));
    await withWorkspaceScope(WORKSPACE, () => store.softDelete('gone', new Date(Date.now() + 60_000)));

    await expect(withWorkspaceScope(WORKSPACE, () =>
      store.addRevision('gone', { payload: zip, archiveKey, contentHash: sha256(zip), frontmatter: {}, skillMd: 'late' }),
    )).rejects.toThrow('gone');

    expect(await revisions('gone')).toHaveLength(1);
    await expireUnused();
    await archivesOn(bucket.storage).sweep();
    expect(await bucket.keys()).toEqual([]);
  });

  it('a file being deleted cannot be taken by a version, even when the sweep dies halfway', async () => {
    const { job } = await enqueuePublish('raced');
    await expireUnused();
    // The file is still there: the sweep died after it chose the file and before deleting it.
    const dying: ArchiveStorage = { ...bucket.storage, remove: () => Promise.reject(new Error('killed')) };
    await expect(archivesOn(dying).sweep()).rejects.toThrow('killed');

    await expect(handlersOn(bucket.storage).createHandler(job, 0)).rejects.toThrow();

    expect(await revisions('raced')).toEqual([]);
    expect(await archivesOn(bucket.storage).sweep()).toBe(1);
    expect(await bucket.keys()).toEqual([]);
  });

  it('a storage that is down refuses the publish instead of accepting a version without a file', async () => {
    const down: ArchiveStorage = { ...bucket.storage, put: () => Promise.reject(new Error('storage down')) };
    const zippedFilesystem = await buildZipBase64([{ path: 'SKILL.md', content: skillMd('refused') }]);

    const res = await request('/v1/skills', { method: 'POST', body: JSON.stringify({ skill_id: 'refused', zippedFilesystem }) }, appWith(down));

    expect(res.status).toBe(500);
    expect(await boss.fetch(JOB_NAMES.CREATE_SKILL)).toEqual([]);
  });
});
