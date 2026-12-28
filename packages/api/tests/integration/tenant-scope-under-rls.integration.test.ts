import { type Pool } from 'pg';
import type PgBoss from 'pg-boss';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';

import { createApp } from '../../src/server/app.js';
import { createNoopLogger } from '../../src/server/logger.js';
import { buildWorkerHandlers } from '../../src/server/wiring.js';
import { registerWorker } from '../../src/server/worker.js';

import { startBoss, TEST_POLLING_INTERVAL_SECONDS } from './_helpers/boss.js';
import { closePool, truncateAll } from './_helpers/db.js';
import { describeIntegration } from './_helpers/env.js';
import { rlsBoundPool } from './_helpers/rls.js';
import { buildZipBase64, skillMd } from './_helpers/zip.js';
import { archivesInMemory, filesInMemory } from './_helpers/storage.js';

/**
 * The catalogue, written and read through the HTTP surface, by a database role that
 * row-level security actually binds.
 *
 * Migration 0016 forces RLS on every workspace table, and its policies admit a row only
 * when `app.workspace_id` matches. A superuser, or a role with BYPASSRLS, ignores those
 * policies, so a suite that connects as one proves nothing about them. Staging connects
 * as a plain owner role, and there every write the console made was refused (42501) while
 * every read came back empty, because the routes and the job worker were handed the raw
 * pool and never set the workspace on their connections.
 *
 * This file connects the app and the worker through a role without either privilege. When
 * the test database user already is such a role, it is used as it is; otherwise the test
 * creates a probe role and switches to it on every connection.
 */

async function waitForState(app: ReturnType<typeof createApp>, operationId: string): Promise<string> {
  let state = '';
  for (let i = 0; i < 60; i++) {
    const res = await app.request(`/v1/operations/${operationId}`);
    if (res.status === 200) {
      state = ((await res.json()) as { state: string }).state;
      if (state === 'ACTIVE' || state === 'FAILED') return state;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return state;
}

describeIntegration('the catalogue under row-level security, through the HTTP surface', () => {
  let pool: Pool;
  let boss: PgBoss;
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    pool = await rlsBoundPool();
    const { rows } = await pool.query<{ bypasses: boolean }>(
      'SELECT rolsuper OR rolbypassrls AS bypasses FROM pg_roles WHERE rolname = current_user',
    );
    expect(rows[0]?.bypasses, 'the connection must be bound by RLS or this file proves nothing').toBe(false);

    boss = await startBoss();
    const handlers = buildWorkerHandlers(pool, archivesInMemory(pool), createNoopLogger());
    registerWorker({ queue: boss, pollingIntervalSeconds: TEST_POLLING_INTERVAL_SECONDS, ...handlers });
    app = createApp({ archiveStorage: filesInMemory,
      pool,
      queue: boss,
      logger: createNoopLogger(),
      reservationHours: 1,
      distribution: { defaultQuota: 100, windowMs: 60_000 },
    });
  }, 60_000);

  beforeEach(truncateAll);

  afterAll(async () => {
    await boss.stop();
    await pool.end();
    await closePool();
  });

  it('a published skill is accepted, written by the worker and listed back', async () => {
    const zip = await buildZipBase64([{ path: 'SKILL.md', content: skillMd('rls-bound', 'Does X. Use when Y.') }]);
    const created = await app.request('/v1/skills', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ skill_id: 'rls-bound', zippedFilesystem: zip }),
    });
    expect(created.status, await created.clone().text()).toBe(202);
    const { operation_id } = (await created.json()) as { operation_id: string };

    expect(await waitForState(app, operation_id)).toBe('ACTIVE');

    const listed = await app.request('/v1/skills');
    expect(listed.status).toBe(200);
    const body = (await listed.json()) as { skills: { skill_id: string }[] };
    expect(body.skills.map((s) => s.skill_id)).toEqual(['rls-bound']);
  }, 60_000);

  it('a bundle is created and listed back', async () => {
    const created = await app.request('/v1/bundles', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'rls-bundle' }),
    });
    expect(created.status, await created.clone().text()).toBe(201);

    const listed = await app.request('/v1/bundles');
    expect(listed.status).toBe(200);
    expect(JSON.stringify(await listed.json())).toContain('rls-bundle');
  });

  it("a bundle's adoption is read back by its publisher", async () => {
    const created = await app.request('/v1/bundles', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'rls-adoption' }),
    });
    expect(created.status).toBe(201);
    const { bundle_id } = (await created.json()) as { bundle_id: string };

    const adoption = await app.request(`/v1/bundles/${bundle_id}/adoption?days=30`);
    expect(adoption.status, await adoption.clone().text()).toBe(200);
    expect(await adoption.json()).toMatchObject({ bundle_id, total_installs: 0, adoption: [] });
  });

  it('a published skill is promoted and its bundle contents read back can be saved back', async () => {
    // The console saves the list it read; the existence checks behind both writes have to
    // see the workspace's own skill and revision under RLS.
    const zip = await buildZipBase64([{ path: 'SKILL.md', content: skillMd('rls-promoted', 'Does X. Use when Y.') }]);
    const published = await app.request('/v1/skills', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ skill_id: 'rls-promoted', zippedFilesystem: zip }),
    });
    const { operation_id } = (await published.json()) as { operation_id: string };
    expect(await waitForState(app, operation_id)).toBe('ACTIVE');
    const { revisions } = (await (await app.request('/v1/skills/rls-promoted/revisions')).json()) as {
      revisions: { revision_id: string }[];
    };
    const created = await app.request('/v1/bundles', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'rls-contents' }),
    });
    const { bundle_id } = (await created.json()) as { bundle_id: string };
    const put = (body: unknown) =>
      app.request(`/v1/bundles/${bundle_id}/items`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

    const promoted = await app.request('/v1/skills/rls-promoted/channels/stable', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ revision_id: revisions[0]!.revision_id }),
    });
    expect(promoted.status, await promoted.clone().text()).toBe(200);
    expect((await put({ items: [{ skill_id: 'rls-promoted', channel: 'stable' }] })).status).toBe(200);
    const listed = (await (await app.request('/v1/bundles')).json()) as { bundles: { bundle_id: string; items: unknown[] }[] };
    const saved = await put({ items: listed.bundles.find((b) => b.bundle_id === bundle_id)!.items });

    expect(saved.status, await saved.clone().text()).toBe(200);
  }, 60_000);

  it('a distribution token minted for a bundle opens that bundle to its holder', async () => {
    // The distribution route runs before any workspace is known: it learns the workspace
    // from the token. Both the token lookup and the bundle read have to work under RLS.
    const created = await app.request('/v1/bundles', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'rls-distributed' }),
    });
    expect(created.status).toBe(201);
    const { bundle_id } = (await created.json()) as { bundle_id: string };

    const minted = await app.request(`/v1/bundles/${bundle_id}/tokens`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ttl_days: 1 }),
    });
    expect(minted.status).toBe(201);
    const { token } = (await minted.json()) as { token: string };

    const fetched = await app.request('/v1/distribution/bundle', { headers: { authorization: `Bearer ${token}` } });
    expect(fetched.status, await fetched.clone().text()).toBe(200);
  });
});
