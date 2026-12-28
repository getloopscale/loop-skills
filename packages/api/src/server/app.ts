import { type ArchiveStorage } from './archives/archive-storage.js';
import { createSkillArchives } from './archives/skill-archives.js';
import { workspaceScope } from './middleware/workspace-scope.js';
import { type AuthVerifier, type QueryExecutor } from 'loopscale-skills';
import {
  DEFAULT_PRINCIPAL,
  type EmbeddingProvider,
  type PayloadValidator,
  type Principal,
  type SecretScanner,
  tenantScopedPool,
} from 'loopscale-skills';
import { createSecretlintScanner } from 'loopscale-skills/validators';
import { createYauzlPayloadValidator } from 'loopscale-skills/validators';
import { Hono, type Context } from 'hono';
import { type Pool } from 'pg';
import type PgBoss from 'pg-boss';

import { createAuthMiddleware } from './auth/middleware.js';
import { createDb } from './db.js';
import { registerAdminKeysRoutes } from './handlers/admin-keys.js';
import { registerAdoptionRoutes, registerDistributionRoutes } from './handlers/distribution.js';
import { registerHealthRoutes } from './handlers/health.js';
import { registerMembersRoutes } from './handlers/members.js';
import { registerOperationsRoutes } from './handlers/operations.js';
import { registerPlatformKeysRoutes } from './handlers/platform-keys.js';
import { registerPublishingRoutes } from './handlers/publishing.js';
import { registerDiscoverabilityRoutes } from './handlers/discoverability.js';
import { registerRetrieveRoutes } from './handlers/retrieve.js';
import { registerSkillsRoutes } from './handlers/skills.js';
import { registerVersionRoutes } from './handlers/version.js';
import { registerLifecycleRoutes } from './handlers/lifecycle.js';
import { registerVisibilityRoutes } from './handlers/visibility.js';
import { registerWebhookEndpointRoutes } from './handlers/webhook-endpoints.js';
import { createJsonLogger, type Logger } from './logger.js';
import { createRateLimiter, type RateLimitConfig } from './middleware/rate-limit.js';
import { createPgRequestCounter } from './middleware/request-counter.js';
import { createObservabilityMiddleware, MetricsRegistry } from './observability/metrics.js';
import { type AppEnv } from './principal-context.js';
import { selectEmbedder } from './providers/embedder-selection.js';
import { createDispatchingRetriever } from './providers/retriever-selection.js';
import { createPgExecutor } from './retrieve/pg-executor.js';
import { createAdoptionStore } from './store/adoption-store.js';
import { createBundlesStore } from './store/bundles-store.js';
import { createChannelsStore } from './store/channels-store.js';
import { createMembersStore } from './store/members-store.js';
import { createOperationsStore } from './store/operations-store.js';
import { createRevisionsStore } from './store/revisions-store.js';
import { createSkillsStore } from './store/skills-store.js';
import { createWebhookEndpointsStore } from './store/webhook-endpoints-store.js';
import { type DnsResolver } from './webhooks/url-safety.js';

const DEFAULT_RESERVATION_HOURS = 24;
export const DEFAULT_RETRIEVE_TIMEOUT_MS = 3_000;
const DEFAULT_MAX_BODY_BYTES = 35 * 1024 * 1024; // ~25MB zip after base64 envelope

export interface CreateAppOptions {
  readonly pool: Pool;
  readonly queue: PgBoss;
  readonly logger?: Logger;
  readonly payloadValidator?: PayloadValidator;
  readonly secretScanner?: SecretScanner;
  /** The bucket of the skill archives. Absent, they stay in the database. */
  readonly archiveStorage?: ArchiveStorage;
  readonly reservationHours?: number;
  readonly maxBodyBytes?: number;
  /** Injectable DNS resolver for the webhook SSRF guard (tests stub this). */
  readonly dnsResolver?: DnsResolver;
  /** Embedder for the retrieve endpoint (defaults to env-selected). */
  readonly embedder?: EmbeddingProvider;
  /**
   * Costura de teste para o executor de consulta, espelhando a do `embedder`.
   *
   * Existe pela mesma razão: sem ela não há como derrubar UMA das metades da busca e provar
   * que o relatório de degradação nomeia a metade certa. Com só a metade vetorial derrubável,
   * "reporta quem caiu" e "reporta sempre vector" são implementações indistinguíveis — e um
   * teste que não as distingue protege a aparência do comportamento, não o comportamento.
   */
  readonly retrieveExecutor?: QueryExecutor;
  /**
   * Resolve QUEM esta chamando — o inquilino e suas capacidades (M11).
   *
   * PORTA, e nao cabecalho, DE PROPOSITO (ADR-M11-2). Aceitar um `x-workspace-id` tornaria o
   * isolamento falsificavel por qualquer cliente: bastaria trocar o cabecalho para ler o
   * catalogo alheio. Enquanto a autenticacao real nao existe (M12), o default resolve para
   * o workspace `default` — a ponte legada, que mantem a instalacao single-tenant intacta.
   *
   * Os testes injetam resolvers distintos para provar isolamento SEM abrir essa porta.
   */
  readonly principalResolver?: (c: Context<AppEnv>) => Principal;
  /**
   * Verificador de credencial (M12). Quando presente, o middleware de auth substitui o
   * `principalResolver` e passa a governar a fronteira: `401` sem credencial válida,
   * `403` com scope insuficiente, `503` quando o backend cai.
   *
   * Ausente = BRIDGE LEGADO: toda requisição colapsa no workspace `default`. É o estado
   * de hoje, preservado de propósito para o M12 entrar sem quebrar quem já consome a API
   * — e o `SECURITY.md` continua declarando que o serviço não deve ser exposto assim.
   */
  readonly authVerifier?: AuthVerifier;
  /**
   * Rate limit por principal (M17). Ausente = desligado — de propósito: um limite ativado
   * por omissão, com número escolhido no escuro, derruba cliente legítimo, que é o risco #2
   * declarado do milestone. Ligar é decisão de operação, com o número vindo de medição.
   */
  readonly rateLimit?: RateLimitConfig;
  /** Quota das rotas de distribuição (M20). Ausente = distribuição desligada. */
  readonly distribution?: { readonly defaultQuota: number; readonly windowMs: number };
  /**
   * Registro de métricas (M17). Injetável para que o operador — e os testes — leiam os
   * agregados sem depender de um backend externo. Ausente = um registro interno é criado.
   */
  readonly metrics?: MetricsRegistry;
  /**
   * Credencial de PLATAFORMA (M22). Ausente = a rota de cunhagem não é registrada.
   *
   * Fail-closed de propósito: um serviço que expõe provisionamento por omissão é pior que um
   * que não o expõe — o operador acredita que está desligado. Ela vive só no control plane.
   */
  readonly platformAdminKey?: string;
}

/** Build the Hono app with injected dependencies (DIP, ADR-3). */
export function createApp(opts: CreateAppOptions): Hono<AppEnv> {
  // Two handles on the same pool. `db` is for the routes that run before any workspace is
  // known (distribution resolves it from a token, platform keys are control plane). Every
  // route registered after `workspaceScope()` must use `scopedDb`: migration 0016 forces
  // row-level security, and only the scoped pool sets `app.workspace_id` on the connection.
  // Without it a non-superuser role has every write refused and every read come back empty.
  const db = createDb(opts.pool);
  const scopedPool = tenantScopedPool(opts.pool);
  const scopedDb = createDb(scopedPool);
  const requestCounter = createPgRequestCounter(db);
  const logger = opts.logger ?? createJsonLogger();

  const app = new Hono<AppEnv>();

  // PRIMEIRO middleware de todos: a latência medida precisa incluir tudo o que vem depois —
  // auth, rate limit, handler. Instrumentar depois do auth mediria só o trecho barato e
  // esconderia justamente a lentidão que importa investigar.
  const metrics = opts.metrics ?? new MetricsRegistry();
  app.use('*', createObservabilityMiddleware({ registry: metrics, logger: opts.logger ?? createJsonLogger() }));

  app.onError((err, c) => {
    logger.error({ err: err instanceof Error ? err.message : String(err) }, 'unhandled error');
    return c.json({ error: 'internal_error' }, 500);
  });

  // ROTAS PÚBLICAS — registradas ANTES do middleware de auth de propósito.
  //
  // No Hono um middleware só alcança as rotas registradas DEPOIS dele, então a ordem aqui
  // É o mecanismo, não convenção. `/v1/health` e `/v1/version` ficam abertos porque atrás
  // de credencial "o serviço caiu" e "minha credencial está errada" produzem a mesma
  // resposta, e quem monitora não consegue separar os dois. O painel /status do LoopScaleCloud e
  // o reconciliador do dev host leem exatamente `/v1/version` sem credencial alguma —
  // fechá-los quebraria a observabilidade da frota inteira, e foi o que um teste de wiring
  // pegou antes de virar incidente.
  // B-119 — readiness probes what the service actually needs in order to serve: Postgres, where
  // the whole catalogue lives, and the queue, which carries distribution. A probe touching
  // neither would answer `ready` for a process that cannot handle a single request.
  registerHealthRoutes(app, async () => ({
    database: await reachable(() => opts.pool.query('SELECT 1')),
    queue: await reachable(() => opts.queue.getQueues()),
  }));
  registerVersionRoutes(app);

  // DISTRIBUIÇÃO — registrada aqui, ANTES do middleware de autenticação interna, porque quem
  // a consome é o cliente de um publisher: não é membro de workspace algum e não tem
  // Principal. Passá-la pelo auth interno exigiria um caminho de exceção lá dentro, e um
  // caminho de exceção é o que se esquece de fechar.
  if (opts.distribution !== undefined) {
    registerDistributionRoutes(app, {
      db,
      scopedDb,
      counter: requestCounter,
      defaultQuota: opts.distribution.defaultQuota,
      windowMs: opts.distribution.windowMs,
      recordInstall: (e) => createAdoptionStore(scopedDb, e.workspaceId).record(e),
      resolveChannel: async (ws, skillId, channel) => {
        const canais = createChannelsStore(scopedDb, ws);
        const alvo = await canais.get(skillId, channel);
        if (alvo === null) return null;
        const versoes = await canais.versionsOf(skillId);
        return {
          revisionId: alvo.revisionId,
          version: versoes.find((v) => v.revisionId === alvo.revisionId)?.version ?? null,
        };
      },
    });
  }

  // O Principal e resolvido UMA vez por requisicao e carregado no contexto; os stores sao
  // construidos JA ESCOPADOS a ele. Nenhum handler recebe um store global.
  // Com verificador, a fronteira é o middleware de auth — ele resolve o Principal a partir
  // da CREDENCIAL, que é a única origem admissível do tenant (M11 DoD #1 + M12 DoD #3).
  // A cunhagem de plataforma é registrada ANTES do middleware de auth: ela tem credencial
  // PRÓPRIA (control plane), e submetê-la ao verificador de chave de usuário a tornaria
  // alcançável por credencial de caminho de dados — o oposto da separação que ela existe para
  // manter. Ausente a credencial, a rota não é registrada e responde 404.
  if (opts.platformAdminKey !== undefined && opts.platformAdminKey !== '') {
    registerPlatformKeysRoutes(app, {
      db,
      logger: opts.logger ?? createJsonLogger(),
      platformAdminKey: opts.platformAdminKey,
    });
  }

  if (opts.authVerifier !== undefined) {
    app.use('*', createAuthMiddleware({ verifier: opts.authVerifier, authRequired: true, logger }));
  }

  const resolvePrincipal = opts.principalResolver ?? ((): Principal => DEFAULT_PRINCIPAL);
  app.use('*', async (c, next) => {
    // Já autenticado pelo middleware acima: não sobrescrever o Principal da credencial.
    if (opts.authVerifier !== undefined) {
      await next();
      return;
    }
    // O middleware `*` do Hono entrega um Context com path genérico; o resolver declara o
    // Context tipado do app. São o mesmo objeto em runtime — o estreitamento explícito evita
    // que a diferença de assinatura vire `any` implícito.
    c.set('principal', resolvePrincipal(c as unknown as Context<AppEnv>));
    await next();
  });

  // Rate limit DEPOIS de o principal existir — nos DOIS caminhos (com e sem verificador).
  //
  // A primeira versão deste wiring o colocou logo após o middleware de auth, e estava errada:
  // sem `authVerifier` o principal só é setado no middleware seguinte, então o limiter leria
  // `undefined` e quebraria justamente a configuração legada que ele deveria proteger.
  //
  // O orçamento é POR PRINCIPAL e não por IP: num registry multi-tenant o IP é o gateway do
  // cliente, então limitar por IP puniria todos os usuários dele pelo excesso de um só — e
  // não conteria nada quando o abuso vem de IPs distintos com a mesma credencial.
  // With the Principal resolved, bind the workspace before any route can reach
  // the database, so PostgreSQL enforces the boundary itself (migration 0016).
  app.use('*', workspaceScope());

  if (opts.rateLimit !== undefined) {
    app.use('*', createRateLimiter({ config: opts.rateLimit, counter: requestCounter }));
  }

  // Rotas de PUBLICAÇÃO (M27) — canais e bundles. Depois do middleware de auth, porque o
  // ator é um publisher autenticado, e sob escopo `skills:publish`: mover um canal aponta
  // todos os consumidores para outro conteúdo, e cunhar credencial de bundle dá acesso ao
  // catálogo a um terceiro. Nenhuma das duas é escrita comum.
  // ADOÇÃO — atrás da autenticação, ao contrário da distribuição logo acima. Quem lê é o
  // publisher autenticado; registrada junto da distribuição (como estava), o Principal ainda
  // não foi resolvido e a rota respondia 404 para sempre.
  if (opts.distribution !== undefined) {
    registerAdoptionRoutes(app, { adoptionFor: (ws: string) => createAdoptionStore(scopedDb, ws) });
  }

  registerPublishingRoutes(app, {
    channelsStoreFor: (ws) => createChannelsStore(scopedDb, ws),
    bundlesStoreFor: (ws) => createBundlesStore(scopedDb, ws),
    skillsStoreFor: (ws) => createSkillsStore(scopedDb, ws),
    revisionsStoreFor: (ws) => createRevisionsStore(scopedDb, ws),
  });

  registerSkillsRoutes(app, {
    ...(opts.archiveStorage !== undefined ? { archives: createSkillArchives(db, opts.archiveStorage) } : {}),
    skillsStoreFor: (ws: string) => createSkillsStore(scopedDb, ws),
    revisionsStoreFor: (ws: string) => createRevisionsStore(scopedDb, ws),
    operationsStoreFor: (ws: string) => createOperationsStore(scopedDb, ws),
    queue: opts.queue,
    payloadValidator: opts.payloadValidator ?? createYauzlPayloadValidator(),
    secretScanner: opts.secretScanner ?? createSecretlintScanner(),
    logger,
    reservationHours: opts.reservationHours ?? envReservationHours(),
    maxBodyBytes: opts.maxBodyBytes ?? envMaxBodyBytes(),
  });
  registerOperationsRoutes(app, { operationsStoreFor: (ws: string) => createOperationsStore(scopedDb, ws) });
  registerMembersRoutes(app, { membersStoreFor: (ws: string) => createMembersStore(scopedDb, ws) });
  registerAdminKeysRoutes(app, { db: scopedDb, membersStoreFor: (ws: string) => createMembersStore(scopedDb, ws) });
  registerVisibilityRoutes(app, { db: scopedDb, membersStoreFor: (ws: string) => createMembersStore(scopedDb, ws) });
  // M32 — o ciclo de vida é escrita de curadoria, ao lado da visibilidade e pelo mesmo motivo:
  // muda o que TODOS os agentes do workspace conseguem descobrir.
  registerLifecycleRoutes(app, { db: scopedDb, logger });
  registerWebhookEndpointRoutes(app, {
    endpointsStoreFor: (ws: string) => createWebhookEndpointsStore(scopedDb, ws),
    logger,
    ...(opts.dnsResolver !== undefined ? { dnsResolver: opts.dnsResolver } : {}),
  });
  // Retriever POR WORKSPACE, como os stores acima — não um singleton de boot.
  //
  // O executor e o embedder continuam sendo criados uma vez (são caros e sem estado de
  // tenant); o que se cria por requisição é o closure que fixa o workspace. Montar o
  // dispatcher uma única vez no boot foi exatamente o que deixou a rota de descoberta
  // servindo o catálogo inteiro a qualquer tenant.
  const retrieveExecutor = opts.retrieveExecutor ?? createPgExecutor(scopedPool);
  const retrieveEmbedder = opts.embedder ?? selectEmbedder();
  // M34 — o diagnóstico de descobribilidade REUSA o retriever da busca: medir "esta skill é
  // achável?" com um mecanismo diferente do que a acha em produção mediria outra coisa.
  //
  // Nada aqui executa a skill — só leitura e uma função pura de diagnóstico.
  registerDiscoverabilityRoutes(app, {
    vizinhasDe: async (ws, texto, topK) => {
      const retriever = createDispatchingRetriever({
        executor: retrieveExecutor,
        embedder: retrieveEmbedder,
        workspaceId: ws,
      });
      const achadas = await retriever.retrieve({ query: texto, topK, strategy: 'hybrid' });
      return achadas.map((s) => ({
        skillId: s.skill_id,
        // O `score` do RRF não é similarity de cosseno — é fusão de rankings. Usá-lo como
        // proxy é a aproximação honesta que temos hoje, e o piso de colisão foi calibrado
        // contra ELE, não contra cosseno. Trocar a fonte exige recalibrar o piso.
        similarity: typeof s.score === 'number' ? s.score : 0,
      }));
    },
    // `provider/model`, não um rótulo nosso: é o que fica gravado em `embeddings`, e é por
    // esse par que dois resultados são (in)comparáveis.
    embedderName: () => `${retrieveEmbedder.provider}/${retrieveEmbedder.model}`,
  });

  registerRetrieveRoutes(app, {
    retrieverFor: (ws: string, onDegradedDaRequisicao?: (perna: 'vector' | 'keyword') => void) =>
      createDispatchingRetriever({
        executor: retrieveExecutor,
        embedder: retrieveEmbedder,
        workspaceId: ws,
        // Teto por perna. O padrão de 3 s é folgado para uma consulta sã (a carga de
        // instrução leva ~6 ms; a busca com embedder sadio fica bem abaixo disto) e apertado
        // o bastante para que uma perna doente não sequestre a resposta — medido em produção:
        // com o provedor de embedding sem crédito, a busca levava 9,4 s.
        ...(retrieveTimeoutMsFromEnv() > 0 ? { timeoutMs: retrieveTimeoutMsFromEnv() } : {}),
        // A queda de uma perna vira LOG, com a razão. Sem isto ela virava lista vazia e a
        // busca respondia 200 com resultado pior — o operador só descobriria pela reclamação
        // de quem consome, se descobrisse.
        onDegraded: (perna, err) => {
          // DOIS destinos, e são públicos diferentes: o log serve quem OPERA o serviço; o
          // coletor da requisição serve quem o INTEGRA, e chega na resposta.
          onDegradedDaRequisicao?.(perna);
          logger.error(
            {
              leg: perna,
              workspace_id: ws,
              reason: err instanceof Error ? err.message : String(err),
            },
            'retrieve degradado',
          );
        },
      }),
    logger,
  });

  return app;
}

/**
 * Teto por perna da busca, em ms. `0` desliga (espera indefinidamente).
 *
 * Configurável porque o valor certo depende do provedor de embedding e da rede de quem opera
 * — fixá-lo no código obrigaria um deploy para ajustar um número operacional.
 */
export function retrieveTimeoutMsFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const bruto = env['LOOPSKILLS_RETRIEVE_TIMEOUT_MS'];
  // AUSENTE e "0" são coisas DIFERENTES: ausente = "não escolhi, use o padrão"; "0" =
  // "escolhi desligar". Colapsá-los foi o defeito: `Number(undefined ?? '')` é **0**, que é
  // finito e >= 0, então a guarda o aceitava como valor legítimo. O teto virava 0, o `> 0`
  // a jusante o descartava, e a busca seguia esperando 9,4 s em produção — com o código do
  // teto presente na imagem, testado e verde. Medido em 2026-08-01.
  if (bruto === undefined || bruto.trim() === '') return DEFAULT_RETRIEVE_TIMEOUT_MS;
  const n = Number(bruto);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_RETRIEVE_TIMEOUT_MS;
}

function envReservationHours(): number {
  const raw = Number(process.env['LOOPSKILLS_ID_RESERVATION_HOURS'] ?? '');
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_RESERVATION_HOURS;
}

function envMaxBodyBytes(): number {
  const raw = Number(process.env['LOOPSKILLS_MAX_BODY_BYTES'] ?? '');
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_MAX_BODY_BYTES;
}

/**
 * Whether a dependency answered, as a readiness check.
 *
 * Swallowing the error here is deliberate and is NOT the swallowed-exception anti-pattern: the
 * question this asks is boolean, the answer is reported in the response body, and the caller of a
 * readiness endpoint wants `unavailable` rather than a 500. What would be wrong is swallowing it
 * silently — the status body names which dependency failed, which is the whole point of `checks`.
 */
export async function reachable(probe: () => Promise<unknown>): Promise<'ok' | 'unavailable'> {
  try {
    await probe();
    return 'ok';
  } catch {
    return 'unavailable';
  }
}
