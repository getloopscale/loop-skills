import { type Principal, type WebhookSendRequest, type WebhookSendResponse, type WebhookSender } from 'loopscale-skills';
import { type Pool } from 'pg';
import type PgBoss from 'pg-boss';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';

import { createApp } from '../../src/server/app.js';
import { createNoopLogger } from '../../src/server/logger.js';
import { registerWebhookWorker } from '../../src/server/webhooks/webhook-delivery-worker.js';
import { buildWebhookPipeline, buildWorkerHandlers, type WebhookPipeline } from '../../src/server/wiring.js';
import { registerWorker } from '../../src/server/worker.js';

import { startBoss, TEST_POLLING_INTERVAL_SECONDS } from './_helpers/boss.js';
import { closePool, getPool, truncateAll } from './_helpers/db.js';
import { describeIntegration } from './_helpers/env.js';
import { rlsBoundPool } from './_helpers/rls.js';
import { buildZipBase64, skillMd } from './_helpers/zip.js';
import { archivesInMemory, filesInMemory } from './_helpers/storage.js';

/**
 * Webhooks of a real workspace, end to end, under a role that row-level security binds.
 *
 * The fan-out, the delivery worker, the dead-letter consumer and the reconciler used to share
 * one store fixed to the legacy `default` workspace. Under RLS the fan-out, which runs inside
 * the operation's workspace scope, filtered on `default` and found no endpoint, so a customer
 * workspace never received a webhook, with no error. The reconciler ran with no scope at all
 * and failed every sweep (loop-skills#166).
 */

const WORKSPACE = 'ws_webhooks_rls';

class RecordingSender implements WebhookSender {
  readonly calls: WebhookSendRequest[] = [];
  send(req: WebhookSendRequest): Promise<WebhookSendResponse> {
    this.calls.push(req);
    return Promise.resolve({ status: 204 });
  }
}

const publicResolver = {
  resolve4: () => Promise.resolve(['93.184.216.34']),
  resolve6: () => Promise.resolve([] as string[]),
};

const principal: Principal = {
  workspaceId: WORKSPACE,
  userId: 'u_webhooks',
  role: 'admin',
  scopes: ['skills:read', 'skills:write', 'skills:admin'],
};

async function waitFor(what: string, predicate: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`${what}: not reached in 45s`);
}

describeIntegration('webhooks of a non-default workspace under row-level security', () => {
  let pool: Pool;
  let boss: PgBoss;
  let sender: RecordingSender;
  let webhooks: WebhookPipeline;
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    pool = await rlsBoundPool();
    const { rows } = await pool.query<{ bypasses: boolean }>(
      'SELECT rolsuper OR rolbypassrls AS bypasses FROM pg_roles WHERE rolname = current_user',
    );
    expect(rows[0]?.bypasses, 'the connection must be bound by RLS or this file proves nothing').toBe(false);

    boss = await startBoss();
    sender = new RecordingSender();
    webhooks = buildWebhookPipeline({ pool, queue: boss, sender, logger: createNoopLogger() });
    const handlers = buildWorkerHandlers(pool, archivesInMemory(pool), createNoopLogger(), webhooks.onTerminal);
    registerWorker({ queue: boss, pollingIntervalSeconds: TEST_POLLING_INTERVAL_SECONDS, ...handlers });
    await registerWebhookWorker({ queue: boss, pollingIntervalSeconds: TEST_POLLING_INTERVAL_SECONDS, deliveryHandler: webhooks.deliveryHandler, dlqHandler: webhooks.dlqHandler });
    app = createApp({ archiveStorage: filesInMemory,
      pool,
      queue: boss,
      logger: createNoopLogger(),
      reservationHours: 1,
      dnsResolver: publicResolver,
      authVerifier: { resolvePrincipal: () => Promise.resolve(principal) },
    });
  }, 60_000);

  beforeEach(async () => {
    await truncateAll();
    sender.calls.length = 0;
  });

  afterAll(async () => {
    await boss.stop();
    await pool.end();
    await closePool();
  });

  const createEndpoint = async (): Promise<string> => {
    const res = await app.request('/v1/webhookEndpoints', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer test' },
      body: JSON.stringify({ url: 'https://hooks.example.com/in', event_types: ['skill.created'] }),
    });
    expect(res.status, await res.clone().text()).toBe(201);
    return ((await res.json()) as { id: string }).id;
  };

  it('delivers the skill.created webhook to an endpoint of that workspace', async () => {
    await createEndpoint();
    const zip = await buildZipBase64([{ path: 'SKILL.md', content: skillMd('hooked', 'Does X. Use when Y.') }]);
    const created = await app.request('/v1/skills', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer test' },
      body: JSON.stringify({ skill_id: 'hooked', zippedFilesystem: zip }),
    });
    expect(created.status, await created.clone().text()).toBe(202);

    await waitFor('a webhook was sent', () => sender.calls.length >= 1);
    const sent = JSON.parse(sender.calls[0]?.body ?? '{}') as { event_type: string; data: { skill_id: string } };
    expect(sent).toMatchObject({ event_type: 'skill.created', data: { skill_id: 'hooked' } });
    const deliveryId = sender.calls[0]?.headers['webhook-id'] ?? '';
    await waitFor('the delivery was marked delivered', async () => {
      const r = await getPool().query<{ delivered_at: Date | null }>(
        'SELECT delivered_at FROM webhook_deliveries WHERE id = $1',
        [deliveryId],
      );
      return r.rows[0]?.delivered_at != null;
    });
  }, 60_000);

  it('the reconciler re-drives an orphaned delivery of that workspace', async () => {
    const endpointId = await createEndpoint();
    // A crash between the outbox insert and the enqueue leaves this row: recorded, never enqueued.
    await getPool().query(
      `INSERT INTO webhook_deliveries (id, workspace_id, endpoint_id, event_type, payload, trace_id, create_time)
       VALUES ('whd_rls_orphan', $1, $2, 'skill.created', $3, 'tr-rls-orphan', now() - interval '5 minutes')`,
      [WORKSPACE, endpointId, JSON.stringify({ event_id: 'evt_o', event_type: 'skill.created', data: { skill_id: 's' } })],
    );

    await expect(webhooks.reconciler.runOnce()).resolves.toBe(1);
    await waitFor('the orphan was delivered', () =>
      sender.calls.some((c) => c.headers['webhook-id'] === 'whd_rls_orphan'),
    );
  }, 60_000);
});
