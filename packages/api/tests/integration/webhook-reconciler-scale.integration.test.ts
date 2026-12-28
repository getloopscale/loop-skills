import { type Pool } from 'pg';
import type PgBoss from 'pg-boss';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';

import { createDb } from '../../src/server/db.js';
import { createNoopLogger } from '../../src/server/logger.js';
import { createPendingDeliveriesStore } from '../../src/server/store/pending-deliveries-store.js';
import { type WebhookReconciler } from '../../src/server/webhooks/webhook-reconciler.js';
import { buildWebhookPipeline } from '../../src/server/wiring.js';

import { startBoss } from './_helpers/boss.js';
import { closePool, getPool, truncateAll } from './_helpers/db.js';
import { describeIntegration } from './_helpers/env.js';
import { rlsBoundPool } from './_helpers/rls.js';

/**
 * The reconciler at the size the service is built for (loop-skills#231). It visited every
 * workspace on each sweep, 7.8 s for 3,000 of them, and started a sweep every 30 s whether or
 * not the last one had ended.
 */
const WORKSPACES = 50_000;
const SWEEP_LIMIT_MS = 30_000;

describeIntegration(`webhook reconciler with ${WORKSPACES} workspaces`, () => {
  let pool: Pool;
  let boss: PgBoss;
  let reconciler: WebhookReconciler;

  beforeAll(async () => {
    pool = await rlsBoundPool();
    // Its own schema: no worker of another run may take the jobs counted here.
    boss = await startBoss({ schema: 'pgboss_reconciler_scale' });
    reconciler = buildWebhookPipeline({
      pool,
      queue: boss,
      sender: { send: () => Promise.resolve({ status: 204 }) },
      logger: createNoopLogger(),
    }).reconciler;
  }, 60_000);

  beforeEach(async () => {
    await truncateAll();
    await boss.clearStorage();
    await getPool().query(
      `WITH w AS (SELECT 'ws_' || n AS id FROM generate_series(1, $1::int) n),
            known AS (INSERT INTO webhook_workspaces (workspace_id) SELECT id FROM w ON CONFLICT DO NOTHING)
       INSERT INTO webhook_endpoints (id, url, secret, workspace_id)
       SELECT 'whe_' || id, 'https://hooks.example.com/in', 's', id FROM w`,
      [WORKSPACES],
    );
  });

  afterAll(async () => {
    await boss.stop();
    await getPool().query('DROP SCHEMA IF EXISTS pgboss_reconciler_scale CASCADE');
    await truncateAll();
    await pool.end();
    await closePool();
  });

  /** One delivery lost before it was enqueued, in each of the first `workspaces`. */
  const loseDeliveries = async (workspaces: number): Promise<void> => {
    await getPool().query(
      `INSERT INTO webhook_deliveries (id, endpoint_id, event_type, payload, workspace_id, create_time)
       SELECT 'whd_' || n, 'whe_ws_' || n, 'skill.created', '{}', 'ws_' || n, now() - interval '5 minutes'
         FROM generate_series(1, $1::int) n`,
      [workspaces],
    );
  };

  const timedSweep = async (): Promise<{ redriven: number; ms: number }> => {
    const startedAt = performance.now();
    const redriven = await reconciler.runOnce();
    return { redriven, ms: performance.now() - startedAt };
  };

  it('an idle sweep, and one with 1,000 lost deliveries, end within the interval', async () => {
    const idle = await timedSweep();
    await loseDeliveries(1_000);
    const busy = await timedSweep();

    expect(idle.redriven).toBe(0);
    expect(busy.redriven).toBe(1_000);
    expect(Math.max(idle.ms, busy.ms)).toBeLessThan(SWEEP_LIMIT_MS);
  });

  it('with a delivery lost in every workspace, a sweep ends within the interval and the next one continues', async () => {
    await loseDeliveries(WORKSPACES);

    const first = await timedSweep();
    const { rows } = await getPool().query<{ left: number }>(
      'SELECT count(*)::int AS left FROM webhook_pending_deliveries WHERE enqueued_at IS NULL',
    );

    expect(first.ms).toBeLessThan(SWEEP_LIMIT_MS);
    expect(first.redriven).toBeGreaterThan(0);
    // What the sweep did not reach is still claimable, and nothing was dropped.
    expect(rows[0]?.left).toBe(WORKSPACES - first.redriven);
  });

  it('a sweep does nothing while another process is sweeping, and works again afterwards', async () => {
    await loseDeliveries(3);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let entered: () => void = () => undefined;
    const holding = new Promise<void>((resolve) => { entered = resolve; });
    const otherProcess = createPendingDeliveriesStore(createDb(getPool())).runExclusively(() => {
      entered();
      return held;
    });
    await holding;

    expect(await reconciler.runOnce()).toBe(0);
    release();
    await otherProcess;

    expect(await reconciler.runOnce()).toBe(3);
  });
});
