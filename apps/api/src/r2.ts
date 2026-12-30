import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { ObjectStore } from '../../../packages/core/artifacts.ts';
import { downloadDisposition } from '../../../packages/core/security.ts';
import type { Config } from './config.ts';

export class R2Store implements ObjectStore {
  readonly client: S3Client;
  constructor(private readonly config: Config['r2']) {
    if (!/^[a-f0-9]{32}$/i.test(config.accountId)) throw new Error('Invalid R2_ACCOUNT_ID');
    this.client = new S3Client({ region: 'auto', endpoint: `https://${config.accountId}.r2.cloudflarestorage.com`, forcePathStyle: true,
      credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey }, requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED' });
  }

  async prepare(key: string, mime: string, size: number) {
    const headers = { 'content-type': mime, 'content-length': String(size), 'if-none-match': '*', 'content-disposition': 'attachment', 'cache-control': 'private, no-store' };
    const url = await getSignedUrl(this.client, new PutObjectCommand({ Bucket: this.config.bucket, Key: key, ContentType: mime, ContentLength: size, IfNoneMatch: '*', ContentDisposition: 'attachment', CacheControl: 'private, no-store' }), {
      expiresIn: this.config.uploadTtl, signableHeaders: new Set(Object.keys(headers)),
    });
    const signed = new Set(new URL(url).searchParams.get('X-Amz-SignedHeaders')?.split(';') ?? []);
    if (Object.keys(headers).some(h => !signed.has(h))) throw new Error('Unsafe presigner: required upload header is not signed');
    return { url, headers, expiresIn: this.config.uploadTtl };
  }

  async head(key: string) {
    try {
      const head = await this.client.send(new HeadObjectCommand({ Bucket: this.config.bucket, Key: key }));
      return { size: head.ContentLength ?? -1, mime: head.ContentType ?? '', etag: head.ETag ?? '' };
    } catch (error) {
      if ((error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 404) return null;
      throw error;
    }
  }

  async download(key: string, name: string) {
    const url = await getSignedUrl(this.client, new GetObjectCommand({ Bucket: this.config.bucket, Key: key, ResponseContentDisposition: downloadDisposition(name), ResponseContentType: 'application/octet-stream' }), { expiresIn: this.config.downloadTtl });
    return { url, headers: {}, expiresIn: this.config.downloadTtl };
  }
}
