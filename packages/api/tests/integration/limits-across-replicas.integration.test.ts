import { type AuthVerifier } from 'loopscale-skills';
import { Pool } from 'pg';
import type PgBoss from 'pg-boss';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';

import { createApp } from '../../src/server/app.js';
import { createDb } from '../../src/server/db.js';
import { createNoopLogger } from '../../src/server/logger.js';
import { createPgRequestCounter, purgeExpiredCounters } from '../../src/server/middleware/request-counter.js';
import { createBundlesStore } from '../../src/server/store/bundles-store.js';

import { startBoss } from './_helpers/boss.js';
import { closePool, getPool, truncateAll } from './_helpers/db.js';
import { describeIntegration, PG_URI } from './_helpers/env.js';
import { filesInMemory } from './_helpers/storage.js';

/**
 * Two replicas behind a load balancer enforce one limit (loop-skills#224). Each used to count
 * in its own memory, so a client got the limit once per replica.
 */
describeIntegration('limits across two replicas', () => {
  let boss: PgBoss;
  const pools: Pool[] = [];

  beforeAll(async () => {
    boss = await startBoss();
    pools.push(new Pool({ connectionString: PG_URI }), new Pool({ connectionString: PG_URI }));
  }, 60_000);
  beforeEach(truncateAll);
  afterAll(async () => {
    await boss.stop();
    await Promise.all(pools.map((p) => p.end()));
    await closePool();
  });

  /** Sends `total` requests at the same time, alternating between the two replicas. */
  const statuses = async (
    options: Partial<Parameters<typeof createApp>[0]>,
    path: string,
    token: string,
    total: number,
  ): Promise<Record<number, number>> => {
    const authVerifier: AuthVerifier = {
      resolvePrincipal: (t) =>
        Promise.resolve({ workspaceId: 'ws_replicas', userId: t, role: 'member', scopes: ['skills:admin'] }),
    };
    const replicas = pools.map((pool) => createApp({ archiveStorage: filesInMemory, pool, queue: boss, logger: createNoopLogger(), authVerifier, ...options }));
    const responses = await Promise.all(
      Array.from({ length: total }, async (_, i) =>
        replicas[i % replicas.length]?.request(path, { headers: { authorization: `Bearer ${token}` } }),
      ),
    );
    const counts: Record<number, number> = {};
    for (const r of responses) counts[r?.status ?? 0] = (counts[r?.status ?? 0] ?? 0) + 1;
    return counts;
  };

  it('a client gets one rate limit, and another client is not affected', async () => {
    const rateLimit = { read: 10, write: 1, windowMs: 60_000 };

    expect(await statuses({ rateLimit }, '/v1/skills', 'abuser', 40)).toEqual({ 200: 10, 429: 30 });
    expect(await statuses({ rateLimit }, '/v1/skills', 'neighbour', 10)).toEqual({ 200: 10 });
  });

  it('a distribution token gets one quota', async () => {
    const bundles = createBundlesStore(createDb(getPool()), 'ws_replicas');
    const bundleId = await bundles.create('shared-quota');
    const { token } = await bundles.mintToken(bundleId, { ttlMs: 60_000, quotaPerWindow: 10 });

    const distribution = { defaultQuota: 1_000, windowMs: 60_000 };
    expect(await statuses({ distribution }, '/v1/distribution/bundle', token, 40)).toEqual({ 200: 10, 429: 30 });
  });

  it('the count restarts when the window ends', async () => {
    const [a, b] = pools.map((p) => createPgRequestCounter(createDb(p)));
    if (a === undefined || b === undefined) throw new Error('two pools expected');

    expect((await a.hit('k', 1, 300)).count).toBe(1);
    expect((await b.hit('k', 1, 300)).count).toBe(2);
    await new Promise((r) => setTimeout(r, 350));

    expect((await b.hit('k', 1, 300)).count).toBe(1);
  });

  it('a client over its limit is refused without another write, and the window does not move', async () => {
    const counter = createPgRequestCounter(createDb(getPool()));
    await counter.hit('k', 1, 60_000);
    const refused = await counter.hit('k', 1, 60_000);

    for (let i = 0; i < 50; i += 1) await counter.hit('k', 1, 60_000);
    const last = await counter.hit('k', 1, 60_000);

    const { rows } = await getPool().query("SELECT count FROM request_counters WHERE bucket_key = 'k'");
    expect(rows).toEqual([{ count: 2 }]);
    // Within a millisecond: the two readings differ in floating-point rounding.
    expect(last.resetsInMs).toBeLessThan(refused.resetsInMs + 1);
  });

  it('the purge removes ended windows and keeps the open ones', async () => {
    const counter = createPgRequestCounter(createDb(getPool()));
    await counter.hit('ended', 5, 1);
    await counter.hit('open', 5, 60_000);
    await new Promise((r) => setTimeout(r, 20));

    expect(await purgeExpiredCounters(createDb(getPool()))).toBe(1);
    const { rows } = await getPool().query('SELECT bucket_key FROM request_counters');
    expect(rows).toEqual([{ bucket_key: 'open' }]);
  });
});
