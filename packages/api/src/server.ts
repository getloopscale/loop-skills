import { pathToFileURL } from 'node:url';

import { runMigrations } from 'loopscale-skills/migrate';

import { archiveStorageFromEnv } from './server/archives/archive-storage.js';
import { grantServiceRoles } from './server/db-roles.js';
import { createPool } from './server/db.js';
import { createJsonLogger } from './server/logger.js';
import {
  buildApi,
  buildWorkerHealth,
  type Drainable,
  resolveProcessKind,
  startHttp,
  startWorkers,
} from './server/processes.js';
import { setupGracefulDrain } from './server/queue/graceful-drain.js';
import { createQueue, createQueues } from './server/queue/queue.js';
import { buildApiKeyVerifier } from './server/wiring.js';

/**
 * Traduz o AMBIENTE nas opções de composição do app (M12 / M17 / M20).
 *
 * Pura e exportada de propósito. Enquanto esta decisão vivia embutida em `main()`, a única
 * forma de verificar a composição de PRODUÇÃO era subir o processo — e ninguém subia: os
 * testes montavam `createApp` com as opções à mão e provavam um sistema que o binário não
 * era. Foi assim que auth, rate limit e distribuição ficaram escritos, testados e desligados,
 * com `GET /v1/skills` respondendo 200 sem credencial no serviço implantado.
 *
 * Separar DECISÃO (esta função) de EFEITO (`main`) é o que torna o gate verificável.
 */
export interface EnvAppOptions {
  readonly authRequired: boolean;
  /** Credencial de plataforma (M22). Vazia = rota de cunhagem NÃO registrada. */
  readonly platformAdminKey?: string;
  readonly rateLimit?: { readonly read: number; readonly write: number; readonly windowMs: number };
  readonly distribution?: { readonly defaultQuota: number; readonly windowMs: number };
}

export function resolveAppOptionsFromEnv(env: Record<string, string | undefined>): EnvAppOptions {
  // Exigir credencial é decisão de OPERAÇÃO, não default de código: ligar por omissão
  // devolveria 401 a todo chamador já integrado no deploy seguinte, sem aviso. Mesmo padrão
  // do loopmem (`parseRequireCredentialEnv`).
  const authRequired = ['true', '1'].includes((env['LOOPSKILLS_AUTH_REQUIRED'] ?? '').trim().toLowerCase());

  // Os DOIS limites são obrigatórios juntos: ligar só um deixa a outra classe de rota sem
  // teto, e meia proteção é pior que nenhuma — passa a impressão de um guard que não existe.
  const read = Number(env['LOOPSKILLS_RATE_LIMIT_READ'] ?? '0');
  const write = Number(env['LOOPSKILLS_RATE_LIMIT_WRITE'] ?? '0');
  const limitesValidos = Number.isFinite(read) && Number.isFinite(write) && read > 0 && write > 0;
  const rateLimit = limitesValidos
    ? { read, write, windowMs: Number(env['LOOPSKILLS_RATE_LIMIT_WINDOW_MS'] ?? '60000') }
    : undefined;

  const quota = Number(env['LOOPSKILLS_DISTRIBUTION_QUOTA'] ?? '0');
  const distribution =
    Number.isFinite(quota) && quota > 0
      ? { defaultQuota: quota, windowMs: Number(env['LOOPSKILLS_DISTRIBUTION_WINDOW_MS'] ?? '60000') }
      : undefined;

  // A credencial de plataforma NÃO tem default: ou o operador a provisiona, ou a rota
  // de cunhagem não existe. Um valor embutido seria um segredo compartilhado por toda
  // instalação — o pior tipo, porque parece configurado.
  const platformAdminKey = (env['LOOPSKILLS_PLATFORM_ADMIN_KEY'] ?? '').trim();

  return {
    authRequired,
    ...(platformAdminKey !== '' ? { platformAdminKey } : {}),
    ...(rateLimit !== undefined ? { rateLimit } : {}),
    ...(distribution !== undefined ? { distribution } : {}),
  };
}

const SHUTDOWN_DEADLINE_MS = 30_000;

async function main(): Promise<void> {
  const logger = createJsonLogger();
  const env = process.env;
  // An argument wins over the variable, so one deployment can run every process of the image
  // with the same environment.
  const kind = resolveProcessKind(process.argv[2] ?? env['LOOPSKILLS_PROCESS']);
  // The role that owns the schema is usually not the one that serves.
  const migrateUri = env['LOOPSKILLS_MIGRATE_PG_URI'] === '' ? undefined : env['LOOPSKILLS_MIGRATE_PG_URI'];
  const uri = kind === 'migrate' && migrateUri !== undefined ? migrateUri : env['LOOPSKILLS_PG_URI'];
  if (uri === undefined || uri === '') {
    logger.error({}, 'LOOPSKILLS_PG_URI is required — refusing to start');
    process.exit(1);
    return;
  }
  const ownsSchema = kind === 'all' || kind === 'migrate';
  const runsWorkers = kind === 'all' || kind === 'worker';
  const port = Number(env['PORT'] ?? '8080');

  // Both pools report the errors of their idle connections through this logger. Without it the
  // process survives a database restart and nobody learns that there was one.
  const pool = createPool(uri, logger);
  const queue = createQueue(uri, logger, { migrate: ownsSchema, supervise: runsWorkers });

  // The schema comes before the queue and the queue before HTTP: a service that listens with no
  // tables answers 200 on health and 500 on everything else. `api` and `worker` may connect as
  // roles that cannot change the schema, so they expect a `migrate` run to have prepared it.
  if (ownsSchema) {
    const migrating = migrateUri === undefined || migrateUri === uri ? pool : createPool(migrateUri, logger);
    await runMigrations(migrating);
    if (migrating !== pool) await migrating.end();
    logger.info({}, 'schema applied');
  }
  await queue.start();
  if (ownsSchema) await createQueues(queue);

  if (kind === 'migrate') {
    const api = env['LOOPSKILLS_API_DB_ROLE'];
    const worker = env['LOOPSKILLS_WORKER_DB_ROLE'];
    await grantServiceRoles(pool, {
      ...(api !== undefined && api !== '' ? { api } : {}),
      ...(worker !== undefined && worker !== '' ? { worker } : {}),
    });
    await queue.stop();
    await pool.end();
    logger.info({ api_role: api ?? null, worker_role: worker ?? null }, 'migration finished');
    return;
  }

  const archiveStorage = archiveStorageFromEnv(env);
  const deps = { pool, queue, logger, ...(archiveStorage !== undefined ? { archiveStorage } : {}) };
  const stopTasks: Drainable = runsWorkers ? await startWorkers(deps) : () => Promise.resolve();

  let stopHttp: Drainable;
  if (kind === 'worker') {
    stopHttp = startHttp(buildWorkerHealth(deps), port, logger, 'loopskills-worker listening');
  } else {
    const envOpts = resolveAppOptionsFromEnv(env);
    logger.info(
      {
        auth_required: envOpts.authRequired,
        rate_limit: envOpts.rateLimit !== undefined,
        distribution: envOpts.distribution !== undefined,
        platform_mint: envOpts.platformAdminKey !== undefined,
      },
      envOpts.authRequired
        ? 'auth ON — credential required on every route except /v1/health and /v1/version'
        : 'auth OFF (LOOPSKILLS_AUTH_REQUIRED != true) — the service must not be exposed like this',
    );
    const { authRequired, ...options } = envOpts;
    const app = buildApi(deps, {
      ...options,
      ...(authRequired ? { authVerifier: buildApiKeyVerifier(pool) } : {}),
    });
    stopHttp = startHttp(app, port, logger, 'loopskills-api listening');
  }

  // The order matters: stop accepting requests, then periodic work, then the queue, and the
  // database last, because each of the others still uses it.
  setupGracefulDrain({
    drainables: [
      stopHttp,
      stopTasks,
      async () => { await queue.stop(); },
      async () => { await pool.end(); },
    ],
    timeoutMs: SHUTDOWN_DEADLINE_MS,
    logger,
  });
}

/**
 * Só sobe o servidor quando ESTE módulo é o entrypoint.
 *
 * Sem a guarda, um `import` deste arquivo executava `main()` — e como ele exige
 * `LOOPSKILLS_PG_URI`, qualquer teste que quisesse verificar a COMPOSIÇÃO derrubava o
 * processo com `process.exit(1)`. Era mais uma razão pela qual ninguém testava o composition
 * root: o módulo não podia ser importado. Separar decisão de efeito exige que o efeito não
 * aconteça só por alguém olhar.
 */
const ehEntrypoint = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (ehEntrypoint) {
  main().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`${JSON.stringify({ level: 'error', msg: 'boot failed', err: message })}\n`);
    process.exit(1);
  });
}
