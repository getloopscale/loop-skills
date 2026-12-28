import { type Principal } from 'loopscale-skills';
import { afterAll, beforeEach, expect, it } from 'vitest';

import { createApp } from '../../src/server/app.js';
import { createDb } from '../../src/server/db.js';
import { createNoopLogger } from '../../src/server/logger.js';
import { createBundlesStore } from '../../src/server/store/bundles-store.js';

import { startBoss } from './_helpers/boss.js';
import { closePool, getPool, truncateAll } from './_helpers/db.js';
import { describeIntegration } from './_helpers/env.js';
import { filesInMemory } from './_helpers/storage.js';

// DELETE /v1/bundles/:bundleId removes the bundle, its items and its distribution tokens (#215).
describeIntegration('DELETE /v1/bundles/:bundleId', () => {
  let boss: Awaited<ReturnType<typeof startBoss>>;

  beforeEach(async () => {
    boss ??= await startBoss();
    await truncateAll();
  });
  afterAll(async () => {
    await boss.stop();
    await closePool();
  });

  const app = (workspaceId = 'ws_pub', scopes: Principal['scopes'] = ['skills:publish']) =>
    createApp({ archiveStorage: filesInMemory,
      pool: getPool(),
      queue: boss,
      logger: createNoopLogger(),
      reservationHours: 1,
      distribution: { defaultQuota: 600, windowMs: 60_000 },
      principalResolver: () => ({ workspaceId, userId: 'u_pub', role: 'admin', scopes }),
    });

  async function bundleWithItemAndToken(workspaceId: string): Promise<{ bundleId: string; token: string }> {
    const store = createBundlesStore(createDb(getPool()), workspaceId);
    const bundleId = await store.create('probe bundle delete');
    await store.setItems(bundleId, [{ skillId: 'sales', channel: 'stable' }]);
    const { token } = await store.mintToken(bundleId, { ttlMs: 86_400_000 });
    return { bundleId, token };
  }

  async function rowsOf(table: 'bundles' | 'bundle_items' | 'distribution_tokens', bundleId: string): Promise<number> {
    const { rows } = await getPool().query<{ n: string }>(
      `SELECT count(*) AS n FROM ${table} WHERE bundle_id = $1`,
      [bundleId],
    );
    return Number(rows[0]?.n);
  }

  it('removes the bundle, its items and its tokens, and the token stops resolving', async () => {
    const { bundleId, token } = await bundleWithItemAndToken('ws_pub');
    const distribution = () =>
      app().request('/v1/distribution/bundle', { headers: { authorization: `Bearer ${token}` } });
    expect((await distribution()).status).toBe(200);

    const res = await app().request(`/v1/bundles/${bundleId}`, { method: 'DELETE' });

    expect(res.status).toBe(204);
    const list = (await (await app().request('/v1/bundles')).json()) as { bundles: { bundle_id: string }[] };
    expect(list.bundles.map((b) => b.bundle_id)).not.toContain(bundleId);
    expect(await rowsOf('bundles', bundleId)).toBe(0);
    expect(await rowsOf('bundle_items', bundleId)).toBe(0);
    expect(await rowsOf('distribution_tokens', bundleId)).toBe(0);
    expect((await distribution()).status).toBe(404);
  });

  it('answers 404 to a second delete of the same bundle', async () => {
    const { bundleId } = await bundleWithItemAndToken('ws_pub');
    expect((await app().request(`/v1/bundles/${bundleId}`, { method: 'DELETE' })).status).toBe(204);

    const again = await app().request(`/v1/bundles/${bundleId}`, { method: 'DELETE' });

    expect(again.status).toBe(404);
  });

  it("answers 404 for another workspace's bundle and leaves it in place", async () => {
    const { bundleId, token } = await bundleWithItemAndToken('ws_other');

    const res = await app('ws_pub').request(`/v1/bundles/${bundleId}`, { method: 'DELETE' });

    expect(res.status).toBe(404);
    expect(await rowsOf('bundles', bundleId)).toBe(1);
    expect(await rowsOf('bundle_items', bundleId)).toBe(1);
    expect(await rowsOf('distribution_tokens', bundleId)).toBe(1);
    const distribution = await app('ws_other').request('/v1/distribution/bundle', {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(distribution.status).toBe(200);
  });

  it('refuses a key without skills:publish and leaves the bundle in place', async () => {
    const { bundleId } = await bundleWithItemAndToken('ws_pub');

    const res = await app('ws_pub', ['skills:read', 'skills:write']).request(`/v1/bundles/${bundleId}`, {
      method: 'DELETE',
    });

    expect(res.status).toBe(403);
    expect(await rowsOf('bundles', bundleId)).toBe(1);
  });
});
