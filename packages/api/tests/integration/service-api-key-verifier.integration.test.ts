import { afterAll, beforeEach, expect, it } from 'vitest';
import { createApp } from '../../src/server/app.js';
import { createNoopLogger } from '../../src/server/logger.js';
import { buildApiKeyVerifier } from '../../src/server/wiring.js';
import { startBoss } from './_helpers/boss.js';
import { closePool, getPool, truncateAll } from './_helpers/db.js';
import { describeIntegration } from './_helpers/env.js';
import { filesInMemory } from './_helpers/storage.js';

/**
 * The verifier the service runs with resolves a key before any workspace scope exists.
 *
 * Resolving the key is what tells the service which workspace a request belongs to, so the
 * lookup cannot wait for a scope. On staging the verifier read `api_keys` through the
 * tenant-scoped pool, which refuses to query without a scope: every authenticated request got
 * 503 `auth_unavailable`, while the platform route that minted the keys kept answering 201.
 */
const PLATFORM_KEY = 'plat_service_verifier_test_key_long_enough';

describeIntegration('service API key verifier', () => {
  let boss: Awaited<ReturnType<typeof startBoss>>;

  beforeEach(async () => {
    boss ??= await startBoss();
    await truncateAll();
  });

  afterAll(async () => {
    await boss.stop();
    await closePool();
  });

  const app = () =>
    createApp({ archiveStorage: filesInMemory,
      pool: getPool(),
      queue: boss,
      logger: createNoopLogger(),
      reservationHours: 1,
      authVerifier: buildApiKeyVerifier(getPool()),
      platformAdminKey: PLATFORM_KEY,
    });

  const mint = async (workspaceId: string): Promise<string> => {
    const res = await app().request('/v1/platform/keys', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${PLATFORM_KEY}` },
      body: JSON.stringify({ workspace_id: workspaceId, scopes: ['skills:read'] }),
    });
    expect(res.status).toBe(201);
    return ((await res.json()) as { token: string }).token;
  };

  it('resolves a minted key to its workspace without a scope in place', async () => {
    const token = await mint('ws_service_verifier');

    const principal = await buildApiKeyVerifier(getPool()).resolvePrincipal(token);

    expect(principal?.workspaceId).toBe('ws_service_verifier');
  });

  it('answers a read made with a minted key instead of auth_unavailable', async () => {
    const token = await mint('ws_service_verifier');

    const res = await app().request('/v1/skills', { headers: { authorization: `Bearer ${token}` } });

    expect(res.status).toBe(200);
  });
});
