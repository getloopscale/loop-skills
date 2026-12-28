import { createHash } from 'node:crypto';

import { createId } from '@paralleldrive/cuid2';
import { createStubEmbedder, type Principal, stubEmbed, tenantScopedPool } from 'loopscale-skills';
import { type Pool } from 'pg';
import type PgBoss from 'pg-boss';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';

import { createApp } from '../../src/server/app.js';
import { createDb } from '../../src/server/db.js';
import {
  createEmbedEnqueuer,
  createEmbedSkillHandler,
  registerEmbedWorker,
} from '../../src/server/embed/embed-worker.js';
import { createNoopLogger } from '../../src/server/logger.js';
import { createEmbeddingsStore } from '../../src/server/store/embeddings-store.js';
import { buildWorkerHandlers } from '../../src/server/wiring.js';
import { registerWorker } from '../../src/server/worker.js';

import { startBoss, TEST_POLLING_INTERVAL_SECONDS } from './_helpers/boss.js';
import { closePool, getPool, truncateAll } from './_helpers/db.js';
import { describeIntegration } from './_helpers/env.js';
import { rlsBoundPool } from './_helpers/rls.js';
import { buildZipBase64, skillMd } from './_helpers/zip.js';
import { archivesInMemory, filesInMemory } from './_helpers/storage.js';

/**
 * Search as the deployed service runs it: over a role that row-level security binds, through
 * the workspace-scoped pool. The other search suites connect as a superuser, which skips every
 * policy, and stayed green while no skill was ever embedded (#229) and no public skill of
 * another workspace was ever found (#230).
 */

const OWN = 'ws_search_own';
const OTHER = 'ws_search_other';
const IMPOSTOR = 'ws_search_impostor';
const TERM = 'quarterly invoice reconciliation';

const principal: Principal = {
  workspaceId: OWN,
  userId: 'u_search',
  role: 'admin',
  scopes: ['skills:read', 'skills:write', 'skills:admin'],
};

interface Found {
  readonly skill_id: string;
  readonly origin?: string;
  readonly publisher?: string;
}

async function waitFor(what: string, predicate: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`${what}: not reached in 15s`);
}

async function seed(workspaceId: string, skillId: string, visibility: string, text = `${skillId} ${TERM}`): Promise<void> {
  const pool = getPool();
  const revisionId = `rev_${createId()}`;
  await pool.query(
    `INSERT INTO skills (workspace_id, skill_id, name, description, latest_revision_id, search_text, visibility)
     VALUES ($1,$2,$2,$3,$4,$5,$6)`,
    [workspaceId, skillId, TERM, revisionId, text, visibility],
  );
  await pool.query(
    `INSERT INTO skill_revisions (revision_id, workspace_id, skill_id, payload, content_hash, frontmatter, skill_md)
     VALUES ($1,$2,$3,'\\x00',$1,'{}'::jsonb,$4)`,
    [revisionId, workspaceId, skillId, `body of ${skillId} in ${workspaceId}`],
  );
  await pool.query(
    `INSERT INTO embeddings (id, workspace_id, revision_id, skill_id, provider, model, dimensions, vector)
     VALUES ($1,$2,$3,$4,'stub','stub',1536,$5::vector)`,
    [`emb_${createId()}`, workspaceId, revisionId, skillId, `[${stubEmbed(text).join(',')}]`],
  );
}

describeIntegration('search under row-level security', () => {
  let pool: Pool;
  let boss: PgBoss;
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    pool = await rlsBoundPool();
    boss = await startBoss();
    const logger = createNoopLogger();
    const embedder = createStubEmbedder();
    const db = createDb(tenantScopedPool(pool));
    const embeddingsStoreFor = (ws: string): ReturnType<typeof createEmbeddingsStore> =>
      createEmbeddingsStore(db, ws);
    const handlers = buildWorkerHandlers(
      pool, archivesInMemory(pool),
      logger,
      createEmbedEnqueuer({ queue: boss, embeddingsStoreFor, logger }),
    );
    const pollingIntervalSeconds = TEST_POLLING_INTERVAL_SECONDS;
    registerWorker({ queue: boss, pollingIntervalSeconds, ...handlers });
    await registerEmbedWorker({
      queue: boss,
      db: createDb(pool),
      pollingIntervalSeconds,
      handler: createEmbedSkillHandler({ embeddingsStoreFor, embedder, logger }),
      logger,
    });
    app = createApp({ archiveStorage: filesInMemory,
      pool,
      queue: boss,
      logger,
      embedder,
      authVerifier: { resolvePrincipal: () => Promise.resolve(principal) },
    });
  }, 60_000);

  beforeEach(truncateAll);

  afterAll(async () => {
    await boss.stop();
    await pool.end();
    await closePool();
  });

  const request = (path: string, init: RequestInit = {}): Promise<Response> =>
    Promise.resolve(
      app.request(path, {
        ...init,
        headers: { 'content-type': 'application/json', authorization: 'Bearer test' },
      }),
    );

  const search = async (strategy: string, filter = ''): Promise<Found[]> => {
    const res = await request(`/v1/skills:retrieve?query=${encodeURIComponent(TERM)}&strategy=${strategy}&topK=20${filter}`);
    expect(res.status, await res.clone().text()).toBe(200);
    return ((await res.json()) as { results: Found[] }).results;
  };

  it('a published skill gets a vector and is found by semantic search', async () => {
    const zip = await buildZipBase64([
      { path: 'SKILL.md', content: skillMd('invoices', `${TERM}. Use when closing the quarter.`) },
    ]);
    const created = await request('/v1/skills', {
      method: 'POST',
      body: JSON.stringify({ skill_id: 'invoices', zippedFilesystem: zip }),
    });
    expect(created.status, await created.clone().text()).toBe(202);

    await waitFor('the skill has an embedding', async () => {
      const { rows } = await getPool().query('SELECT 1 FROM embeddings WHERE workspace_id = $1', [OWN]);
      return rows.length === 1;
    });
    expect((await search('vector')).map((s) => s.skill_id)).toEqual(['invoices']);
  }, 30_000);

  for (const strategy of ['keyword', 'vector', 'hybrid']) {
    it(`[${strategy}] finds public skills of other workspaces and no private or shared one`, async () => {
      await seed(OWN, 'mine', 'private');
      await seed(OTHER, 'their-public', 'public');
      await seed(OTHER, 'their-private', 'private');
      await seed(OTHER, 'their-shared', 'shared');

      const found = new Map((await search(strategy)).map((s) => [s.skill_id, s.origin]));
      expect(Object.fromEntries(found)).toEqual({ mine: 'own', 'their-public': 'public' });
    });
  }

  for (const strategy of ['keyword', 'vector', 'hybrid']) {
    it(`[${strategy}] shows the skills of two publishers with one id as different skills`, async () => {
      await seed(OWN, 'deploy-helper', 'private');
      await seed(OTHER, 'deploy-helper', 'public');
      await seed(IMPOSTOR, 'deploy-helper', 'public');

      const found = await search(strategy);
      expect(found.map((s) => s.origin).sort()).toEqual(['own', 'public', 'public']);
      expect(new Set(found.map((s) => s.publisher)).size).toBe(3);
      expect(JSON.stringify(found), 'the workspace id of the publisher stays private').not.toContain(OTHER);
    });
  }

  it('finds a public skill of a category however far it is from the query', async () => {
    await seed(OTHER, 'far-away', 'public', 'an unrelated text');
    await getPool().query("UPDATE skills SET category = 'Sales'");
    await getPool().query(
      `INSERT INTO skills (workspace_id, skill_id, name, description, latest_revision_id, visibility)
         SELECT $1, 'near-' || n, 'n', 'd', 'rev-near-' || n, 'public' FROM generate_series(1, 300) n`, [OTHER]);
    await getPool().query(
      `INSERT INTO skill_revisions (revision_id, workspace_id, skill_id, payload, content_hash, frontmatter, skill_md)
         SELECT 'rev-near-' || n, $1, 'near-' || n, '\\x00', n::text, '{}', '' FROM generate_series(1, 300) n`, [OTHER]);
    await getPool().query(
      `INSERT INTO embeddings (id, workspace_id, revision_id, skill_id, provider, model, dimensions, vector)
         SELECT 'emb-near-' || n, $1, 'rev-near-' || n, 'near-' || n, 'stub', 'stub', 1536, $2::vector FROM generate_series(1, 300) n`,
      [OTHER, `[${stubEmbed(TERM).join(',')}]`]);

    expect((await search('vector', '&category=Sales')).map((s) => s.skill_id)).toEqual(['far-away']);
    expect(await search('vector')).toHaveLength(20);
  });

  it('a public skill leaves the search of the others when it is hidden, deleted or replaced', async () => {
    const vectorsSeen = async (): Promise<number> => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query("SELECT set_config('app.workspace_id', $1, true)", [OWN]);
        return (await client.query('SELECT 1 FROM embeddings')).rows.length;
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    };
    await seed(OTHER, 'theirs', 'public');
    expect(await vectorsSeen()).toBe(1);

    await getPool().query("UPDATE skills SET visibility = 'private'");
    expect(await vectorsSeen()).toBe(0);
    await getPool().query("UPDATE skills SET visibility = 'public'");
    expect(await vectorsSeen()).toBe(1);
    await getPool().query("UPDATE skills SET latest_revision_id = 'rev_next'");
    expect(await vectorsSeen(), 'the vector of a version that is no longer current').toBe(0);
    await getPool().query("UPDATE skills SET latest_revision_id = (SELECT revision_id FROM embeddings)");
    await getPool().query('UPDATE skills SET deleted_at = now()');
    expect(await vectorsSeen()).toBe(0);
  });

  it('the publisher id does not confirm a guess of the workspace name', async () => {
    await seed(OTHER, 'theirs', 'public');
    const [found] = await search('keyword');

    const digest = createHash('sha256').update(OTHER).digest('hex');
    expect(found?.publisher).toMatch(/^pub_[0-9a-f]{32}$/);
    expect(found?.publisher).not.toBe(`pub_${digest.slice(0, 32)}`);
  });

  it('serves the instructions of the publisher asked for, never of another with the same id', async () => {
    await seed(OTHER, 'deploy-helper', 'public');
    await seed(IMPOSTOR, 'deploy-helper', 'public');
    await seed(OTHER, 'their-private', 'private');
    const instructionsOf = (id: string, publisher = ''): Promise<Response> => request(`/v1/skills/${id}/instructions${publisher}`);

    const publishers = (await search('keyword')).map((s) => s.publisher ?? '');
    const bodies = await Promise.all(publishers.map(async (publisher) =>
      (await (await instructionsOf('deploy-helper', `?publisher=${publisher}`)).json()) as { instructions: string; origin: string; publisher: string }));
    expect(bodies.map((b) => b.instructions).sort()).toEqual([`body of deploy-helper in ${IMPOSTOR}`, `body of deploy-helper in ${OTHER}`]);
    expect(bodies.map((b) => b.publisher)).toEqual(publishers);
    expect(bodies.map((b) => b.origin)).toEqual(['public', 'public']);

    const ambiguous = await instructionsOf('deploy-helper');
    expect(ambiguous.status).toBe(409);
    expect(await ambiguous.json()).toMatchObject({ error: 'publisher_required' });
    expect((await instructionsOf('their-private')).status).toBe(404);
    expect((await instructionsOf('their-private', `?publisher=${publishers[0] ?? ''}`)).status).toBe(404);

    await seed(OWN, 'deploy-helper', 'private');
    expect(await (await instructionsOf('deploy-helper')).json()).toMatchObject({ origin: 'own', instructions: `body of deploy-helper in ${OWN}` });
  });
});
