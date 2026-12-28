import { type Principal } from 'loopscale-skills';
import { afterAll, beforeEach, expect, it } from 'vitest';

import { createApp } from '../../src/server/app.js';
import { createDb } from '../../src/server/db.js';
import { createNoopLogger } from '../../src/server/logger.js';
import { createMembersStore } from '../../src/server/store/members-store.js';
import { createSkillsStore } from '../../src/server/store/skills-store.js';

import { startBoss } from './_helpers/boss.js';
import { closePool, getPool, truncateAll } from './_helpers/db.js';
import { describeIntegration } from './_helpers/env.js';
import { filesInMemory, storedFile } from './_helpers/storage.js';

/**
 * M27 — as rotas que faltavam: CANAIS e BUNDLES.
 *
 * Os dois stores existiam completos e **sem chamador de produção**: canal existia só no
 * store, e `createBundlesStore` só era invocado por teste. Um publisher não conseguia criar
 * um bundle por meio suportado — a distribuição inteira era inalcançável, e o marco estava
 * marcado como entregue.
 */

const WS = 'ws_rotas';

const principalDe = (userId: string, scopes: Principal['scopes']): Principal => ({
  workspaceId: WS,
  userId,
  role: 'member',
  scopes,
});

describeIntegration('M27 — rotas de canal e de bundle', () => {
  let boss: Awaited<ReturnType<typeof startBoss>>;

  beforeEach(async () => {
    boss ??= await startBoss();
    await truncateAll();
    const pool = getPool();
    for (const [id, email] of [['u_admin', 'a@p.dev'], ['u_leitor', 'l@p.dev']]) {
      await pool.query('INSERT INTO users (user_id,email) VALUES ($1,$2)', [id, email]);
    }
    const membros = createMembersStore(createDb(pool), WS);
    await membros.upsert('u_admin', 'admin');
    await membros.upsert('u_leitor', 'member');

    // Duas revisões versionadas: a lista de versões e a promoção de canal precisam de mais
    // de uma para provar qualquer coisa.
    const skills = createSkillsStore(createDb(pool), WS);
    await skills.createWithRevision({
      skillId: 'vendas', name: 'vendas', description: 'd',
      archiveKey: await storedFile(), contentHash: 'h-1.0.0',
      frontmatter: {}, skillMd: '#', version: '1.0.0',
    });
    await skills.addRevision('vendas', {
      archiveKey: await storedFile(), contentHash: 'h-1.1.0',
      frontmatter: {}, skillMd: '#', version: '1.1.0',
    });
  });
  afterAll(async () => {
    await boss.stop();
    await closePool();
  });

  const app = (userId = 'u_admin', scopes: Principal['scopes'] = ['skills:admin']) =>
    createApp({ archiveStorage: filesInMemory,
      pool: getPool(),
      queue: boss,
      logger: createNoopLogger(),
      reservationHours: 1,
      distribution: { defaultQuota: 100, windowMs: 60_000 },
      principalResolver: () => principalDe(userId, scopes),
    });

  const json = (body: unknown) => ({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

  // ---- CANAIS -------------------------------------------------------------------------

  it('lista as versões de uma skill — o que `isNotNull(version)` descartava', async () => {
    const res = await app().request('/v1/skills/vendas/versions');
    expect(res.status).toBe(200);
    const b = (await res.json()) as { versions: { version: string; revision_id: string }[] };
    expect(b.versions.map((v) => v.version).sort()).toEqual(['1.0.0', '1.1.0']);
    // A CHAVE é `revision_id`, snake_case, como em TODA a API. Sem esta asserção a rota
    // vazava a forma interna do store (`revisionId`) e o teste seguia verde: ele conferia
    // só o campo em que os dois lados por acaso concordavam.
    expect(b.versions.every((v) => typeof v.revision_id === 'string')).toBe(true);
    expect(b.versions.some((v) => 'revisionId' in v)).toBe(false);
  });

  it('promove uma revisão a um canal, e o canal passa a apontar para ela', async () => {
    const { rows } = await getPool().query<{ revision_id: string }>(
      "SELECT revision_id FROM skill_revisions WHERE workspace_id=$1 AND version='1.0.0'",
      [WS],
    );
    const rev = rows[0]!.revision_id;

    const put = await app().request('/v1/skills/vendas/channels/stable', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ revision_id: rev }),
    });
    expect(put.status).toBe(200);

    const get = await app().request('/v1/skills/vendas/channels');
    const b = (await get.json()) as { channels: { channel: string; revision_id: string }[] };
    expect(b.channels.find((c) => c.channel === 'stable')?.revision_id).toBe(rev);
  });

  it('promover exige escopo de PUBLICAÇÃO — leitura não move canal', async () => {
    // Canal é o que um consumidor segue: mover um aponta todos os clientes para outro
    // conteúdo. É publicação, não escrita comum.
    const res = await app('u_leitor', ['skills:read']).request('/v1/skills/vendas/channels/stable', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ revision_id: 'rev_qualquer' }),
    });
    expect(res.status).toBe(403);
  });

  it('canal de skill inexistente é 404, nunca cria', async () => {
    const res = await app().request('/v1/skills/nao-existe/channels');
    expect(res.status).toBe(404);
  });

  // ---- BUNDLES ------------------------------------------------------------------------

  it('cria bundle, define itens e cunha credencial — a jornada do publisher', async () => {
    const criar = await app().request('/v1/bundles', json({ name: 'pacote-do-cliente' }));
    expect(criar.status).toBe(201);
    const { bundle_id } = (await criar.json()) as { bundle_id: string };

    const itens = await app().request(`/v1/bundles/${bundle_id}/items`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ items: [{ skill_id: 'vendas', channel: 'stable' }] }),
    });
    expect(itens.status).toBe(200);

    const token = await app().request(`/v1/bundles/${bundle_id}/tokens`, json({ ttl_days: 30, label: 'cliente-a' }));
    expect(token.status).toBe(201);
    const t = (await token.json()) as { token: string; expires_at: string };
    expect(t.token, 'o segredo é devolvido uma única vez').toBeTruthy();
    expect(t.expires_at, 'credencial de terceiro SEM prazo é a que ninguém revoga').toBeTruthy();
  });

  // ---- References that do not exist -----------------------------------------------------

  const promote = (skillId: string, revisionId: string) =>
    app().request(`/v1/skills/${skillId}/channels/stable`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ revision_id: revisionId }),
    });

  const putItems = (bundleId: string, items: unknown[]) =>
    app().request(`/v1/bundles/${bundleId}/items`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ items }),
    });

  it('promoting a revision that does not exist is refused and the channel stays put', async () => {
    const res = await promote('vendas', 'rev_does_not_exist');

    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: 'unknown_revision' });
    const get = await app().request('/v1/skills/vendas/channels');
    const b = (await get.json()) as { channels: { channel: string }[] };
    expect(b.channels.find((c) => c.channel === 'stable')).toBeUndefined();
  });

  it("promoting another skill's revision is refused", async () => {
    await createSkillsStore(createDb(getPool()), WS).createWithRevision({
      skillId: 'outra', name: 'outra', description: 'd',
      archiveKey: await storedFile(), contentHash: 'h-outra',
      frontmatter: {}, skillMd: '#', version: '1.0.0',
    });
    const { rows } = await getPool().query<{ revision_id: string }>(
      "SELECT revision_id FROM skill_revisions WHERE workspace_id=$1 AND skill_id='outra'",
      [WS],
    );

    const res = await promote('vendas', rows[0]!.revision_id);

    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: 'unknown_revision' });
  });

  it('a bundle item naming a skill that does not exist is refused and the contents stay put', async () => {
    const criar = await app().request('/v1/bundles', json({ name: 'com-fantasma' }));
    const { bundle_id } = (await criar.json()) as { bundle_id: string };

    const res = await putItems(bundle_id, [
      { skill_id: 'vendas', channel: 'stable' },
      { skill_id: 'no-such-skill', channel: 'stable' },
    ]);

    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: 'unknown_skill', skill_id: 'no-such-skill' });
    const listed = (await (await app().request('/v1/bundles')).json()) as { bundles: { bundle_id: string; items: unknown[] }[] };
    expect(listed.bundles.find((b) => b.bundle_id === bundle_id)?.items).toEqual([]);
  });

  it('a bundle item list naming a skill twice is refused and the contents stay put', async () => {
    const criar = await app().request('/v1/bundles', json({ name: 'em-dobro' }));
    const { bundle_id } = (await criar.json()) as { bundle_id: string };
    await putItems(bundle_id, [{ skill_id: 'vendas', channel: 'stable' }]);

    const res = await putItems(bundle_id, [
      { skill_id: 'vendas', channel: 'stable' },
      { skill_id: 'vendas', channel: 'beta' },
    ]);

    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: 'duplicate_skill', skill_id: 'vendas' });
    const listed = (await (await app().request('/v1/bundles')).json()) as { bundles: { bundle_id: string; items: unknown[] }[] };
    expect(listed.bundles.find((b) => b.bundle_id === bundle_id)?.items).toEqual([{ skill_id: 'vendas', channel: 'stable' }]);
  });

  it('bundle items are listed with the same keys the update takes', async () => {
    const criar = await app().request('/v1/bundles', json({ name: 'ida-e-volta' }));
    const { bundle_id } = (await criar.json()) as { bundle_id: string };
    await putItems(bundle_id, [{ skill_id: 'vendas', channel: 'stable' }]);

    const listed = (await (await app().request('/v1/bundles')).json()) as { bundles: { bundle_id: string; items: unknown[] }[] };

    expect(listed.bundles.find((b) => b.bundle_id === bundle_id)?.items).toEqual([{ skill_id: 'vendas', channel: 'stable' }]);
  });

  it('criar bundle exige escopo de publicação', async () => {
    const res = await app('u_leitor', ['skills:read']).request('/v1/bundles', json({ name: 'x' }));
    expect(res.status).toBe(403);
  });

  it('cunhar credencial SEM prazo é recusado — o prazo é obrigatório aqui', async () => {
    // Diferente das chaves internas: credencial entregue a terceiro sem validade é a que
    // sobrevive à relação comercial que a justificava.
    const criar = await app().request('/v1/bundles', json({ name: 'p2' }));
    const { bundle_id } = (await criar.json()) as { bundle_id: string };
    const res = await app().request(`/v1/bundles/${bundle_id}/tokens`, json({ label: 'sem-prazo' }));
    expect(res.status).toBe(400);
  });

  it('bundle de OUTRO inquilino é 404 — nunca 403', async () => {
    const criar = await app().request('/v1/bundles', json({ name: 'meu' }));
    const { bundle_id } = (await criar.json()) as { bundle_id: string };

    const alheio = createApp({ archiveStorage: filesInMemory,
      pool: getPool(),
      queue: boss,
      logger: createNoopLogger(),
      reservationHours: 1,
      distribution: { defaultQuota: 100, windowMs: 60_000 },
      principalResolver: (): Principal => ({ workspaceId: 'ws_outro', userId: 'u_x', role: 'admin', scopes: ['skills:admin'] }),
    });
    expect((await alheio.request(`/v1/bundles/${bundle_id}/items`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ items: [] }),
    })).status).toBe(404);
  });
});
