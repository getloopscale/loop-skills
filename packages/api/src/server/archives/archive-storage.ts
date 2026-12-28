import { DeleteObjectsCommand, GetObjectCommand, PutObjectCommand, S3Client, type S3ClientConfig } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

/** The bucket that keeps the zip of each skill version. */
export interface ArchiveStorage {
  /** The storage refuses bytes whose SHA-256 is not `sha256` (hex). */
  put(key: string, bytes: Buffer, sha256: string): Promise<void>;
  get(key: string): Promise<Buffer>;
  /** Up to 1,000 keys. A key that is not there is not an error. */
  remove(keys: readonly string[]): Promise<void>;
  /** An address that downloads the file, with no other credential, for `seconds`. */
  signedUrl(key: string, filename: string, seconds: number): Promise<string>;
}

export interface ArchiveStorageConfig {
  readonly bucket: string;
  readonly region: string;
  /** For a storage other than AWS. */
  readonly endpoint?: string;
  /** The address clients download from, when it is not the one the service uses. */
  readonly publicEndpoint?: string;
  /** Without them the SDK looks for the credentials of the machine, such as an IAM role. */
  readonly credentials?: { readonly accessKeyId: string; readonly secretAccessKey: string };
}

/** Throws when no bucket is set: the service has nowhere else to keep the archives. */
export function archiveStorageFromEnv(env: NodeJS.ProcessEnv): ArchiveStorage {
  const read = (name: string): string | undefined => {
    const value = env[`LOOPSKILLS_S3_${name}`]?.trim();
    return value === '' ? undefined : value;
  };
  const bucket = read('BUCKET');
  if (bucket === undefined) throw new Error('LOOPSKILLS_S3_BUCKET is required: the skill archives live in an S3 bucket');
  const endpoint = read('ENDPOINT');
  const publicEndpoint = read('PUBLIC_ENDPOINT');
  const accessKeyId = read('ACCESS_KEY_ID');
  const secretAccessKey = read('SECRET_ACCESS_KEY');
  if ((accessKeyId === undefined) !== (secretAccessKey === undefined)) {
    throw new Error('LOOPSKILLS_S3_ACCESS_KEY_ID and LOOPSKILLS_S3_SECRET_ACCESS_KEY go together: set both, or neither');
  }
  return createS3ArchiveStorage({
    bucket,
    region: read('REGION') ?? 'us-east-1',
    ...(endpoint !== undefined ? { endpoint } : {}),
    ...(publicEndpoint !== undefined ? { publicEndpoint } : {}),
    ...(accessKeyId !== undefined && secretAccessKey !== undefined ? { credentials: { accessKeyId, secretAccessKey } } : {}),
  });
}

export function createS3ArchiveStorage(config: ArchiveStorageConfig): ArchiveStorage {
  const Bucket = config.bucket;
  const clientFor = (endpoint: string | undefined): S3Client => {
    const options: S3ClientConfig = {
      region: config.region,
      // Servers other than AWS rarely answer at `bucket.host`.
      forcePathStyle: true,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
      // The SDK waits forever by default, and a publish or a worker would wait with it.
      requestHandler: { connectionTimeout: 5_000, requestTimeout: 30_000 },
      ...(endpoint !== undefined ? { endpoint } : {}),
      ...(config.credentials !== undefined ? { credentials: config.credentials } : {}),
    };
    return new S3Client(options);
  };
  const client = clientFor(config.endpoint);
  const signer = config.publicEndpoint === undefined ? client : clientFor(config.publicEndpoint);

  return {
    async put(Key, bytes, sha256) {
      await client.send(
        new PutObjectCommand({
          Bucket,
          Key,
          Body: bytes,
          ContentType: 'application/zip',
          ContentLength: bytes.byteLength,
          ChecksumSHA256: Buffer.from(sha256, 'hex').toString('base64'),
        }),
      );
    },

    async get(Key) {
      const { Body } = await client.send(new GetObjectCommand({ Bucket, Key }));
      if (Body === undefined) throw new Error(`the storage returned no body for ${Key}`);
      return Buffer.from(await Body.transformToByteArray());
    },

    async remove(keys) {
      if (keys.length === 0) return;
      const { Errors } = await client.send(
        new DeleteObjectsCommand({ Bucket, Delete: { Objects: keys.map((Key) => ({ Key })), Quiet: true } }),
      );
      // S3 answers 200 even when some of the keys were not deleted.
      const first = Errors?.[0];
      if (first !== undefined) {
        throw new Error(`the storage did not delete ${Errors?.length ?? 0} file(s): ${first.Key ?? '?'} (${first.Code ?? '?'})`);
      }
    },

    signedUrl(Key, filename, expiresIn) {
      return getSignedUrl(
        signer,
        new GetObjectCommand({
          Bucket,
          Key,
          ResponseContentType: 'application/zip',
          ResponseContentDisposition: `attachment; filename="${filename}"`,
        }),
        { expiresIn },
      );
    },
  };
}
