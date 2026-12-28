/**
 * Test-support entry (`loopskills-api/testkit`) — boots an in-process
 * registry (HTTP app + create/update/delete workers) bound to a Postgres URI and
 * exposes it as a `fetch`-shaped function. Lets sibling packages (the CLI) run a
 * real validate→publish→retrieve E2E WITHOUT importing pg / pg-boss / hono types.
 */
import { type AddressInfo } from 'node:net';

import { CreateBucketCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { serve } from '@hono/node-server';
import { Pool } from 'pg';

import { createApp } from './server/app.js';
import { createS3ArchiveStorage } from './server/archives/archive-storage.js';
import { createSkillArchives } from './server/archives/skill-archives.js';
import { createDb } from './server/db.js';
import { createNoopLogger } from './server/logger.js';
import { createQueue, JOB_NAMES } from './server/queue/queue.js';
import { buildWorkerHandlers } from './server/wiring.js';
import { registerWorker } from './server/worker.js';

export interface TestRegistry {
  /** `fetch`-shaped: routes calls into the in-process app (any host accepted). */
  readonly fetch: typeof globalThis.fetch;
  /** Reset all domain tables between cases. */
  truncate(): Promise<void>;
  /** Address of the same registry over HTTP, for what a call in process does not show, such as redirects. */
  readonly url: string;
  /** Overwrites every archive in the bucket with other bytes. Needs `s3Endpoint`. */
  corruptArchives(): Promise<void>;
  /** Stop the server and the queue, and close the pool. */
  stop(): Promise<void>;
}

export interface TestRegistryOptions {
  /** Keeps the archives in a new bucket of this S3 server, whose credentials are `test-access` and `test-secret`. */
  readonly s3Endpoint?: string;
}

async function createTestBucket(endpoint: string) {
  const config = {
    bucket: `registry-${Date.now()}`,
    region: 'us-east-1',
    endpoint,
    credentials: { accessKeyId: 'test-access', secretAccessKey: 'test-secret' },
  };
  const s3 = new S3Client({ ...config, forcePathStyle: true });
  await s3.send(new CreateBucketCommand({ Bucket: config.bucket }));
  return { s3, bucket: config.bucket, storage: createS3ArchiveStorage(config) };
}

export async function startTestRegistry(pgUri: string, options: TestRegistryOptions = {}): Promise<TestRegistry> {
  const pool = new Pool({ connectionString: pgUri });
  // Silencioso de propósito no testkit — mas EXPLÍCITO, não omitido: o compilador agora
  // exige a decisão, que é o ponto do LT-039.
  const queue = createQueue(pgUri, { info: () => undefined, error: () => undefined });
  await queue.start();
  await queue.createQueue(JOB_NAMES.CREATE_SKILL);
  await queue.createQueue(JOB_NAMES.UPDATE_SKILL);
  await queue.createQueue(JOB_NAMES.DELETE_SKILL);
  const archives = options.s3Endpoint === undefined ? undefined : await createTestBucket(options.s3Endpoint);
  const h = buildWorkerHandlers(
    pool,
    createNoopLogger(),
    undefined,
    archives === undefined ? undefined : createSkillArchives(createDb(pool), archives.storage),
  );
  await registerWorker({
    queue,
    createHandler: h.createHandler,
    updateHandler: h.updateHandler,
    deleteHandler: h.deleteHandler,
  });
  const app = createApp({ pool, queue, ...(archives !== undefined ? { archiveStorage: archives.storage } : {}) });
  const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((resolve) => { server.once('listening', resolve); });
  const fetch = ((input: string | URL | Request, init?: RequestInit) =>
    app.request(input, init)) as unknown as typeof globalThis.fetch;
  return {
    fetch,
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    async corruptArchives() {
      if (archives === undefined) throw new Error('this registry has no bucket');
      const { s3, bucket: Bucket } = archives;
      for (const { Key } of (await s3.send(new ListObjectsV2Command({ Bucket }))).Contents ?? []) {
        await s3.send(new PutObjectCommand({ Bucket, Key, Body: 'not the published archive' }));
      }
    },
    async truncate() {
      await pool.query(
        'TRUNCATE TABLE embeddings, webhook_deliveries, webhook_endpoints, operations, skill_revisions, skills RESTART IDENTITY CASCADE',
      );
    },
    async stop() {
      await new Promise((resolve) => server.close(resolve));
      await queue.stop();
      await pool.end();
    },
  };
}
