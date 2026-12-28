import { fileURLToPath } from 'node:url';

import { type MigrationMeta, readMigrationFiles } from 'drizzle-orm/migrator';
import type { Pool, PoolClient } from 'pg';

/**
 * Advisory lock que serializa a migração entre réplicas.
 *
 * Constante arbitrária porém FIXA: o valor não significa nada, mas precisa ser o mesmo em
 * todo processo que migra este banco — é o que faz duas réplicas competirem pelo mesmo lock
 * em vez de cada uma pegar o seu e as duas passarem.
 */
const MIGRATION_LOCK_ID = 4_872_119;

/**
 * Pasta das migrations resolvida RELATIVA a este módulo.
 *
 * O caminho é idêntico em `src/` e em `dist/` porque o build copia os `.sql` para o espelho
 * compilado. Isso vale mais do que parece: uma variável de ambiente com o caminho seria um
 * segundo lugar para errar, e um caminho relativo ao CWD quebraria conforme de onde o
 * processo foi iniciado — que é justamente o que difere entre rodar local e rodar na imagem.
 */
const MIGRATIONS_FOLDER = fileURLToPath(new URL('./migrations', import.meta.url));

/**
 * Aplica o schema. A imagem passa a ser autossuficiente: não existe passo manual entre puxar
 * a imagem e ter um serviço que serve.
 *
 * POR QUE NO BOOT, e não num job separado. O `drizzle-kit` é devDependency e não existe na
 * imagem de produção — só o migrator do `drizzle-orm`, que é dependência de produção. Um job
 * separado exigiria uma segunda imagem (ou o retorno das devDependencies, desfazendo a
 * eliminação de 41 CVEs). O `pg-boss` já bootstrapa o próprio schema no boot deste mesmo
 * servidor; migrar aqui é o precedente que o produto já adota.
 *
 * O QUE ISSO CORRIGE. Sem este passo o serviço subia com ZERO tabelas: `/v1/health` devolvia
 * 200 — porque ele é estático de propósito — enquanto `/v1/skills` devolvia 500. Um serviço
 * "saudável" servindo erro em tudo é pior do que um serviço fora do ar, porque o painel o
 * conta como frota completa.
 */
export async function runMigrations(pool: Pool, migrationsFolder: string = MIGRATIONS_FOLDER): Promise<void> {
  const client = await pool.connect();
  try {
    await lockMigrations(client);
    // The table drizzle-orm created in the databases that already exist.
    await client.query('CREATE SCHEMA IF NOT EXISTS drizzle');
    await client.query(
      'CREATE TABLE IF NOT EXISTS drizzle.__drizzle_migrations (id serial PRIMARY KEY, hash text NOT NULL, created_at bigint)',
    );
    const { rows } = await client.query<{ last: string | null }>('SELECT max(created_at) AS last FROM drizzle.__drizzle_migrations');
    const last = Number(rows[0]?.last ?? 0);
    for (const migration of readMigrationFiles({ migrationsFolder })) {
      if (migration.folderMillis > last) await applyMigration(client, migration);
    }
  } finally {
    // Closing the connection releases the lock and every setting made on it.
    client.release(true);
  }
}

/**
 * A session lock, because the migrations commit one by one. It is polled and not waited for:
 * CREATE INDEX CONCURRENTLY waits for every open statement, including one that waits for this
 * lock, and the two would block each other.
 */
async function lockMigrations(client: PoolClient): Promise<void> {
  for (;;) {
    const { rows } = await client.query<{ locked: boolean }>('SELECT pg_try_advisory_lock($1) AS locked', [MIGRATION_LOCK_ID]);
    if (rows[0]?.locked === true) return;
    await pause();
  }
}

/** First line of a migration whose statements commit one by one. Each must be safe to repeat. */
const NO_TRANSACTION = /^-- no-transaction\b/;
/**
 * A statement that waits for a table lock blocks every query that arrives after it. It gives up
 * after this long, lets them through and tries again.
 */
const LOCK_TIMEOUT_MS = 3_000;
const LOCK_ATTEMPTS = 40;
/** lock_not_available and deadlock_detected. */
const LOCK_ERRORS = new Set<unknown>(['55P03', '40P01']);

const pause = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 1_000));

/**
 * Applies one migration and commits it. The migrator of drizzle-orm runs all the pending ones
 * in a single transaction, which kept the first table lock until the last index was built: 88 s
 * without reads or writes on 874,300 skills.
 */
async function applyMigration(client: PoolClient, migration: MigrationMeta): Promise<void> {
  const inTransaction = !NO_TRANSACTION.test(migration.sql[0] ?? '');
  for (let attempt = 1; ; attempt++) {
    try {
      if (inTransaction) await client.query('BEGIN');
      for (const statement of migration.sql) {
        // CONCURRENTLY waits for old transactions while blocking nobody, so it may take its time.
        await client.query(`SET lock_timeout = ${statement.includes(' CONCURRENTLY ') ? 0 : LOCK_TIMEOUT_MS}`);
        await client.query(statement);
      }
      await client.query('INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ($1, $2)', [
        migration.hash,
        migration.folderMillis,
      ]);
      if (inTransaction) await client.query('COMMIT');
      return;
    } catch (err) {
      if (inTransaction) await client.query('ROLLBACK').catch(() => undefined);
      if (attempt === LOCK_ATTEMPTS || !LOCK_ERRORS.has((err as { code?: unknown }).code)) throw err;
      await pause();
    }
  }
}
