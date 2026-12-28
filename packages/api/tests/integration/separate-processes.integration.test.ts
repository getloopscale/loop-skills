import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';

import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';

import { grantServiceRoles } from '../../src/server/db-roles.js';

import { closePool, getPool } from './_helpers/db.js';
import { describeIntegration, PG_URI } from './_helpers/env.js';
import { startStorage, type TestStorage } from './_helpers/storage.js';
import { buildZipBase64, skillMd } from './_helpers/zip.js';

/**
 * The API and the workers as the deploy runs them: the real entry point, in separate operating
 * system processes, each connected as its own role, on a database a `migrate` run prepared.
 */
const DATABASE = 'loopskills_separate_processes';
/** Owns the database and its tables, and is no superuser: what an operator gives the service. */
const OWNER_ROLE = 'loopskills_test_owner';
const API_ROLE = 'loopskills_test_api';
const WORKER_ROLE = 'loopskills_test_worker';
const ROLES = [OWNER_ROLE, API_ROLE, WORKER_ROLE];
const PASSWORD = 'local-test-only';
const PACKAGE_DIR = fileURLToPath(new URL('../..', import.meta.url));

const uriFor = (role?: string): string => {
  const uri = new URL(PG_URI);
  uri.pathname = `/${DATABASE}`;
  if (role !== undefined) {
    uri.username = role;
    uri.password = PASSWORD;
  }
  return uri.toString();
};

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => {
        if (address === null || typeof address === 'string') reject(new Error('no free port'));
        else resolve(address.port);
      });
    });
  });
}

interface Service {
  readonly url: string;
  readonly output: () => string;
  stop(): Promise<number | null>;
}

describeIntegration('API and workers as separate processes', () => {
  const running = new Set<Service>();
  let admin: Pool;
  let bucket: TestStorage;

  const launch = (kind: string, uri: string, extra: Record<string, string>): { child: ChildProcess; output: () => string } => {
    let output = '';
    // Only what the process needs: an embedding key of the host would turn the stub off.
    const env = { PATH: process.env['PATH'] ?? '', LOOPSKILLS_PG_URI: uri, ...extra };
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts', kind], { cwd: PACKAGE_DIR, env });
    child.stdout.on('data', (d: Buffer) => { output += d.toString(); });
    child.stderr.on('data', (d: Buffer) => { output += d.toString(); });
    return { child, output: () => output };
  };

  const start = async (kind: 'api' | 'worker', role: string): Promise<Service> => {
    const port = await freePort();
    const { child, output } = launch(kind, uriFor(role), { PORT: String(port), ...bucket.env });
    const exited = once(child, 'exit') as Promise<[number | null]>;
    const service: Service = {
      url: `http://127.0.0.1:${port}`,
      output,
      stop: async () => {
        running.delete(service);
        child.kill('SIGTERM');
        return (await exited)[0];
      },
    };
    running.add(service);
    await eventually(`${kind} ready`, async () => (await fetch(`${service.url}/v1/health/ready`)).status === 200, output);
    return service;
  };

  const eventually = async (what: string, check: () => Promise<boolean>, output: () => string = () => ''): Promise<void> => {
    const deadline = Date.now() + 30_000;
    let last: unknown;
    while (Date.now() < deadline) {
      try {
        if (await check()) return;
      } catch (err) {
        last = err;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`${what}: not reached in 30s (${String(last)})\n${output()}`);
  };

  const migrate = async (extra: Record<string, string>): Promise<{ code: number | null; output: string }> => {
    const { child, output } = launch('migrate', uriFor(OWNER_ROLE), extra);
    const [code] = (await once(child, 'exit')) as [number | null];
    return { code, output: output() };
  };

  const publish = async (api: Service, skillId: string): Promise<string> => {
    const zippedFilesystem = await buildZipBase64([{ path: 'SKILL.md', content: skillMd(skillId) }]);
    const res = await fetch(`${api.url}/v1/skills`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ skill_id: skillId, zippedFilesystem }),
    });
    expect(res.status, await res.clone().text()).toBe(202);
    return ((await res.json()) as { operation_id: string }).operation_id;
  };

  const vectors = async (skillId: string): Promise<number> => {
    const { rows } = await admin.query<{ n: number }>('SELECT count(*)::int AS n FROM embeddings WHERE skill_id = $1', [skillId]);
    return rows[0]?.n ?? 0;
  };

  beforeAll(async () => {
    await getPool().query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
    for (const role of ROLES) {
      await getPool().query(`DROP ROLE IF EXISTS ${role}`);
      await getPool().query(`CREATE ROLE ${role} LOGIN PASSWORD '${PASSWORD}'`);
    }
    await getPool().query(`CREATE DATABASE ${DATABASE} OWNER ${OWNER_ROLE}`);
    bucket = await startStorage('processes');
    admin = new Pool({ connectionString: uriFor() });
    await admin.query('CREATE EXTENSION IF NOT EXISTS vector');
    const { code, output } = await migrate({ LOOPSKILLS_API_DB_ROLE: API_ROLE, LOOPSKILLS_WORKER_DB_ROLE: WORKER_ROLE });
    expect(code, output).toBe(0);
  }, 90_000);

  afterEach(async () => {
    await Promise.all([...running].map((s) => s.stop()));
  });

  afterAll(async () => {
    await admin.end();
    await getPool().query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
    for (const role of ROLES) await getPool().query(`DROP ROLE IF EXISTS ${role}`);
    await closePool();
  });

  it('replicas that start together all grant the roles', async () => {
    const owner = new Pool({ connectionString: uriFor(OWNER_ROLE), max: 6 });
    try {
      for (let round = 0; round < 5; round++) {
        await Promise.all(
          Array.from({ length: 6 }, () => grantServiceRoles(owner, { api: API_ROLE, worker: WORKER_ROLE })),
        );
      }
    } finally {
      await owner.end();
    }
  });

  it('the API answers with no worker, and the worker drains the queue with no API', async () => {
    const api = await start('api', API_ROLE);
    await publish(api, 'split-skill');
    expect((await fetch(`${api.url}/v1/skills`)).status).toBe(200);
    expect(await vectors('split-skill')).toBe(0);
    expect(await api.stop(), api.output()).toBe(0);

    const worker = await start('worker', WORKER_ROLE);
    await eventually('the skill is published and embedded', async () => (await vectors('split-skill')) === 1, worker.output);
    expect(await worker.stop(), worker.output()).toBe(0);

    const restarted = await start('api', API_ROLE);
    const skill = (await (await fetch(`${restarted.url}/v1/skills/split-skill`)).json()) as { latest_revision_id: string };
    const download = await fetch(`${restarted.url}/v1/skills/split-skill/revisions/${skill.latest_revision_id}/payload`);
    expect(download.status).toBe(200);
    expect(download.redirected, 'the file comes from the bucket').toBe(true);
  });

  it('the worker updates and deletes a skill with the rights of its role', async () => {
    const [api, worker] = [await start('api', API_ROLE), await start('worker', WORKER_ROLE)];
    const skill = `${api.url}/v1/skills/short-lived`;
    await publish(api, 'short-lived');
    await eventually('published', async () => (await fetch(skill)).status === 200, worker.output);

    const update = await fetch(`${skill}?updateMask=description`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ description: 'changed' }),
    });
    expect(update.status).toBe(202);
    expect((await fetch(skill, { method: 'DELETE' })).status).toBe(202);

    await eventually('deleted', async () => (await fetch(skill)).status === 404, worker.output);
  });

  it('the worker serves its health and no API', async () => {
    const worker = await start('worker', WORKER_ROLE);

    expect((await fetch(`${worker.url}/v1/health`)).status).toBe(200);
    expect((await fetch(`${worker.url}/v1/skills`)).status).toBe(404);
  });

  it('each role reaches only the tables its process uses', async () => {
    const refused = async (role: string, statement: string): Promise<string | undefined> => {
      const pool = new Pool({ connectionString: uriFor(role) });
      try {
        await pool.query(statement);
        return undefined;
      } catch (err) {
        return (err as { code?: string }).code;
      } finally {
        await pool.end();
      }
    };
    const INSUFFICIENT_PRIVILEGE = '42501';

    for (const table of ['api_keys', 'users', 'workspace_users', 'distribution_tokens']) {
      expect(await refused(WORKER_ROLE, `SELECT 1 FROM ${table}`), table).toBe(INSUFFICIENT_PRIVILEGE);
    }
    for (const table of ['embedding_backlog', 'archive_backlog']) {
      expect(await refused(API_ROLE, `SELECT 1 FROM ${table}`), table).toBe(INSUFFICIENT_PRIVILEGE);
    }
    expect(await refused(API_ROLE, 'DELETE FROM pgboss.job')).toBe(INSUFFICIENT_PRIVILEGE);
    expect(await refused(API_ROLE, 'ALTER TABLE skills DISABLE ROW LEVEL SECURITY')).toBe(INSUFFICIENT_PRIVILEGE);
    expect(await refused(API_ROLE, 'SELECT 1 FROM api_keys')).toBeUndefined();
  });

  it('migrate refuses a role that row-level security does not bind', async () => {
    await getPool().query(`ALTER ROLE ${API_ROLE} BYPASSRLS`);
    try {
      const { code, output } = await migrate({ LOOPSKILLS_API_DB_ROLE: API_ROLE });
      expect(code).not.toBe(0);
      expect(output).toContain('exempt from row-level security');
    } finally {
      await getPool().query(`ALTER ROLE ${API_ROLE} NOBYPASSRLS`);
    }
  });

  it('migrate refuses a role that a policy lets into every workspace', async () => {
    const database = new Pool({ connectionString: uriFor() });
    await database.query(`CREATE POLICY opened ON skills TO ${WORKER_ROLE} USING (true)`);
    try {
      const { code, output } = await migrate({ LOOPSKILLS_WORKER_DB_ROLE: WORKER_ROLE });
      expect(code).not.toBe(0);
      expect(output).toContain('row-level security policies of its own');
    } finally {
      await database.query('DROP POLICY opened ON skills');
      await database.end();
    }
  });
});
