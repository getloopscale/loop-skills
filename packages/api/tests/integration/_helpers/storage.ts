import { CreateBucketCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import { vi } from 'vitest';

import { type ArchiveStorage, createS3ArchiveStorage } from '../../../src/server/archives/archive-storage.js';

/** A server that speaks S3. The credentials are those it is started with in CI and locally. */
const ENDPOINT = process.env['LOOPSKILLS_TEST_S3_ENDPOINT'] ?? 'http://127.0.0.1:7079';
const CREDENTIALS = { accessKeyId: 'test-access', secretAccessKey: 'test-secret' };
const REGION = 'us-east-1';

export interface TestStorage {
  readonly storage: ArchiveStorage;
  /** What a process needs in its environment to use this bucket. */
  readonly env: Record<string, string>;
  keys(): Promise<string[]>;
}

/** Creates a bucket of its own. A suite that needs one fails when the server is not there. */
export async function startStorage(name: string): Promise<TestStorage> {
  const bucket = `${name}-${Date.now()}`;
  const s3 = new S3Client({ region: REGION, endpoint: ENDPOINT, forcePathStyle: true, credentials: CREDENTIALS });
  // The container may have started a moment ago.
  await vi.waitFor(() => s3.send(new CreateBucketCommand({ Bucket: bucket })), { timeout: 20_000, interval: 500 });
  return {
    storage: createS3ArchiveStorage({ bucket, region: REGION, endpoint: ENDPOINT, credentials: CREDENTIALS }),
    env: {
      LOOPSKILLS_S3_BUCKET: bucket,
      LOOPSKILLS_S3_REGION: REGION,
      LOOPSKILLS_S3_ENDPOINT: ENDPOINT,
      LOOPSKILLS_S3_ACCESS_KEY_ID: CREDENTIALS.accessKeyId,
      LOOPSKILLS_S3_SECRET_ACCESS_KEY: CREDENTIALS.secretAccessKey,
    },
    keys: async () => ((await s3.send(new ListObjectsV2Command({ Bucket: bucket }))).Contents ?? []).map((o) => o.Key ?? ''),
  };
}
