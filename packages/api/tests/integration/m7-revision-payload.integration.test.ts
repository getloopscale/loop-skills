import { DEFAULT_WORKSPACE_ID } from 'loopscale-skills';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';

import { createApp } from '../../src/server/app.js';
import { createDb } from '../../src/server/db.js';
import { createNoopLogger } from '../../src/server/logger.js';
import { createRevisionsStore } from '../../src/server/store/revisions-store.js';
import { createSkillsStore } from '../../src/server/store/skills-store.js';

import { startBoss } from './_helpers/boss.js';
import { closePool, getPool, truncateAll } from './_helpers/db.js';
import { describeIntegration } from './_helpers/env.js';
import { filesInMemory, storedFile } from './_helpers/storage.js';

/** `GET /v1/skills/{id}/revisions/{revisionId}/payload`, for the workspace and the skill in the URL only. */
describeIntegration('download of a revision', () => {
  let boss: Awaited<ReturnType<typeof startBoss>>;
  beforeAll(async () => { boss = await startBoss(); });
  beforeEach(truncateAll);
  afterAll(async () => { await boss.stop(); await closePool(); });

  const publish = async (skillId: string, contentHash: string): Promise<{ revisionId: string; archiveKey: string }> => {
    const archiveKey = await storedFile();
    await createSkillsStore(createDb(getPool()), DEFAULT_WORKSPACE_ID).createWithRevision({
      skillId, name: skillId, description: 'demo', archiveKey, contentHash, frontmatter: {}, skillMd: '# demo',
    });
    const [revision] = await createRevisionsStore(createDb(getPool()), DEFAULT_WORKSPACE_ID).listBySkill(skillId);
    if (revision === undefined) throw new Error('no revision was published');
    return { revisionId: revision.revision_id, archiveKey };
  };
  const get = (path: string) =>
    createApp({ pool: getPool(), queue: boss, archiveStorage: filesInMemory, logger: createNoopLogger(), reservationHours: 1 }).request(path);

  it('redirects to the file of that revision, with its hash', async () => {
    const { revisionId, archiveKey } = await publish('demo', 'hash-demo');

    const res = await get(`/v1/skills/demo/revisions/${revisionId}/payload`);

    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(`memory:${archiveKey}`);
    expect(res.headers.get('x-content-hash')).toBe('hash-demo');
  });

  it('a revision asked for under another skill is not found', async () => {
    const { revisionId } = await publish('demo', 'hash-demo');
    await publish('other', 'hash-other');

    expect((await get(`/v1/skills/other/revisions/${revisionId}/payload`)).status).toBe(404);
    expect((await get('/v1/skills/demo/revisions/rev_nope/payload')).status).toBe(404);
  });

  it('a revision of a deleted skill is not found', async () => {
    const { revisionId } = await publish('demo', 'hash-demo');
    await createSkillsStore(createDb(getPool()), DEFAULT_WORKSPACE_ID).softDelete('demo', new Date(Date.now() + 60_000));

    expect((await get(`/v1/skills/demo/revisions/${revisionId}/payload`)).status).toBe(404);
  });

  it('the key of a file does not cross workspaces', async () => {
    const { revisionId } = await publish('demo', 'hash-demo');

    expect(await createRevisionsStore(createDb(getPool()), 'ws_other').getArchiveKey(revisionId)).toBeNull();
  });
});
