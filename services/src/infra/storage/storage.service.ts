import { Injectable, Inject, Logger } from '@nestjs/common';
import { DRIZZLE_DB, type DrizzleDb } from '../../database/database.module';
import { rawOrigin, isRawKey, type RawOrigin } from './raw-origin';
import {
  artifactFile,
  artifactKey,
  artifactMime,
  writeImmutable,
  type ArtifactOrigin,
} from './artifact-origin';
export type { ArtifactOrigin } from './artifact-origin';
import { ConfigService } from '@nestjs/config';
import * as fs from 'fs';
import * as path from 'path';
import {
  S3Client,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

import {
  PART_SIZE,
  partCount,
  partDigests,
  mismatch,
  unavailable,
  type UploadTarget,
} from './multipart';
import {
  createLocal,
  finishLocal,
  verifyLocalTarget,
  verifyLocalParts,
  withLocalStorage,
} from './local-multipart';
import { finishR2, targetDigest, verifyR2Parts, withR2 } from './r2-multipart';
export { PART_SIZE as UPLOAD_PART_SIZE, type UploadTarget } from './multipart';

export type StorageFailureReason =
  | 'timeout'
  | 'reset'
  | 'throttled'
  | 'provider_unavailable'
  | 'source_missing'
  | 'configuration'
  | 'unknown';

// Convert SDK evidence here. Do not carry raw commands, object paths or
// provider messages across the storage boundary.
export class StorageTransferError extends Error {
  constructor(readonly reason: StorageFailureReason) {
    super('Storage transfer failed');
  }

  static fromProvider(error: unknown, operation: 'download' | 'upload') {
    const failure = error as {
      code?: unknown;
      name?: unknown;
      $metadata?: { httpStatusCode?: unknown };
    } | null;
    const status = failure?.$metadata?.httpStatusCode;
    const code = failure?.code ?? failure?.name;
    if (code === 'NoSuchKey' && operation === 'download')
      return new StorageTransferError('source_missing');
    if (
      code === 'AccessDenied' ||
      code === 'NoSuchBucket' ||
      code === 'CredentialsProviderError' ||
      status === 401 ||
      status === 403
    )
      return new StorageTransferError('configuration');
    if (
      code === 'ETIMEDOUT' ||
      code === 'TimeoutError' ||
      code === 'RequestTimeout' ||
      status === 408 ||
      status === 504
    )
      return new StorageTransferError('timeout');
    if (code === 'ECONNRESET') return new StorageTransferError('reset');
    if (
      code === 'SlowDown' ||
      code === 'Throttling' ||
      code === 'ThrottlingException' ||
      status === 429
    )
      return new StorageTransferError('throttled');
    if (
      code === 'ServiceUnavailable' ||
      code === 'InternalError' ||
      status === 500 ||
      status === 502 ||
      status === 503
    )
      return new StorageTransferError('provider_unavailable');
    return new StorageTransferError('unknown');
  }
}

export interface StoragePart {
  partNumber: number;
  url: string;
}

export interface StorageInitiateResult {
  objectId: string;
  key: string;
  uploadId: string;
  partSize: number;
  parts: StoragePart[];
}

export interface CompletedPart {
  PartNumber: number;
  ETag: string;
}

@Injectable()
export class StorageService {
  private readonly logger = new Logger(StorageService.name);

  // Cloudflare R2 S3-Compatible Driver
  private readonly s3Client?: S3Client;
  private readonly partSigner?: S3Client;
  private readonly r2BucketName?: string;
  private readonly r2PublicUrl?: string;

  constructor(
    private readonly configService: ConfigService,
    @Inject(DRIZZLE_DB) private readonly db?: DrizzleDb,
  ) {
    // Cloudflare R2 configuration
    const accountId = this.configService.get<string>('r2.accountId');
    const accessKeyId = this.configService.get<string>('r2.accessKeyId');
    const secretAccessKey =
      this.configService.get<string>('r2.secretAccessKey');
    const bucketName = this.configService.get<string>('r2.bucketName');
    this.r2PublicUrl = this.configService.get<string>('r2.publicUrl');

    if (
      accountId &&
      accessKeyId &&
      secretAccessKey &&
      bucketName &&
      !accessKeyId.includes('placeholder')
    ) {
      this.r2BucketName = bucketName;
      const options = {
        region: 'auto',
        endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
        credentials: {
          accessKeyId,
          secretAccessKey,
        },
      };
      this.s3Client = new S3Client(options);
      // Presigning has no body. An automatic checksum here signs an empty
      // payload and causes valid client PUTs to fail. Other transfers retain
      // the SDK's default checksum policy.
      this.partSigner = new S3Client({
        ...options,
        requestChecksumCalculation: 'WHEN_REQUIRED',
      });
      this.logger.log(
        `Cloudflare R2 storage driver initialized for bucket: ${bucketName}`,
      );
    } else {
      this.logger.log(
        'Cloudflare R2 credentials not fully specified. Resilient local storage pipeline active.',
      );
    }
  }

  isR2Enabled(): boolean {
    return !!(this.s3Client && this.r2BucketName);
  }

  getDefaultBucketId(): string {
    return this.r2BucketName || 'vedora-local';
  }

  artifactOrigin(): ArtifactOrigin {
    if (!this.isR2Enabled())
      return { backend: 'local', bucket: 'vedora-local' };
    const bucket = this.configService.get<string>('r2.artifactBucket');
    // No legacy public/CDN bucket as a default. Operators must separately
    // verify that the dedicated bucket has no route bypassing the gateway.
    if (
      !bucket ||
      !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket) ||
      bucket === this.r2BucketName ||
      this.configService.get<boolean>('r2.artifactBucketPrivate') !== true
    )
      throw new StorageTransferError('configuration');
    return { backend: 'r2', bucket };
  }

  private checkArtifact(origin: ArtifactOrigin, key: string) {
    if (!artifactKey(key)) throw new StorageTransferError('configuration');
    if (origin.backend === 'local' && origin.bucket === 'vedora-local') return;
    if (
      origin.backend !== 'r2' ||
      !this.isR2Enabled() ||
      origin.bucket !== this.artifactOrigin().bucket
    )
      throw new StorageTransferError('configuration');
  }

  // Private origin operations for the worker and the publication gateway.
  // Never consult the flat cache or substitute a different backend.
  async readArtifact(origin: ArtifactOrigin, key: string): Promise<Buffer> {
    this.checkArtifact(origin, key);
    try {
      if (origin.backend === 'local')
        return await fs.promises.readFile(artifactFile(key));
      const result = await this.s3Client!.send(
        new GetObjectCommand({ Bucket: origin.bucket, Key: key }),
      );
      if (!result.Body) throw new StorageTransferError('provider_unavailable');
      return Buffer.from(await result.Body.transformToByteArray());
    } catch (error) {
      if (error instanceof StorageTransferError) throw error;
      if (
        origin.backend === 'local' &&
        (error as NodeJS.ErrnoException)?.code === 'ENOENT'
      )
        throw new StorageTransferError('source_missing');
      throw StorageTransferError.fromProvider(error, 'download');
    }
  }

  async putArtifact(
    origin: ArtifactOrigin,
    key: string,
    bytes: Buffer,
  ): Promise<void> {
    this.checkArtifact(origin, key);
    if (!bytes.length) throw new StorageTransferError('unknown');
    try {
      if (origin.backend === 'local') await writeImmutable(key, bytes);
      else
        await this.s3Client!.send(
          new PutObjectCommand({
            Bucket: origin.bucket,
            Key: key,
            Body: bytes,
            IfNoneMatch: '*',
            ContentType: artifactMime(key),
          }),
        );
    } catch (error) {
      // A lost acknowledgement or retried create-only PUT may already have
      // stored the correct bytes. Only an exact read-back is success.
      const stored = await this.readArtifact(origin, key).catch(() => null);
      if (stored?.equals(bytes)) return;
      throw StorageTransferError.fromProvider(error, 'upload');
    }
    const stored = await this.readArtifact(origin, key);
    if (!stored.equals(bytes)) throw new StorageTransferError('unknown');
  }

  private provider(target: UploadTarget) {
    if (
      !this.s3Client ||
      target.backend !== 'r2' ||
      target.bucket !== this.r2BucketName
    )
      unavailable();
    return this.s3Client;
  }

  async createUpload(target: UploadTarget): Promise<string> {
    partCount(target.size);
    if (target.backend === 'local')
      return withLocalStorage(() => createLocal(target));
    return withR2(async () => {
      const create = new CreateMultipartUploadCommand({
        Bucket: target.bucket,
        Key: target.key,
        ContentType: 'video/mp4',
        Metadata: { 'vedora-target': targetDigest(target) },
      });
      // A second wire attempt can allocate another ID for the same key.
      // Restrict this command only, preserving managed retries for transfers.
      let sent = false;
      create.middlewareStack.add(
        (next) => (args) => {
          if (sent) unavailable();
          sent = true;
          return next(args);
        },
        {
          step: 'finalizeRequest',
          priority: 'low',
          name: 'singleCreateAttempt',
        },
      );
      const created = await this.provider(target).send(create);
      if (
        !created.UploadId ||
        (created.Key !== undefined && created.Key !== target.key) ||
        (created.Bucket !== undefined && created.Bucket !== target.bucket)
      )
        unavailable();
      return created.UploadId;
    });
  }

  async refreshUpload(
    target: UploadTarget,
    uploadId: string,
  ): Promise<StorageInitiateResult> {
    if (!uploadId) mismatch();
    const count = partCount(target.size);
    const parts: StoragePart[] = [];
    if (target.backend === 'local') {
      await withLocalStorage(() => verifyLocalTarget(target, uploadId));
      const api = this.apiBase();
      for (let partNumber = 1; partNumber <= count; partNumber++) {
        const query = new URLSearchParams({
          bucketId: target.bucket,
          key: target.key,
          partNumber: String(partNumber),
          uploadId,
        });
        parts.push({
          partNumber,
          url: api + '/storage/mock-upload?' + query.toString(),
        });
      }
    } else {
      this.provider(target);
      const client = this.partSigner;
      if (!client) unavailable();
      for (let partNumber = 1; partNumber <= count; partNumber++) {
        const command = new UploadPartCommand({
          Bucket: target.bucket,
          Key: target.key,
          UploadId: uploadId,
          PartNumber: partNumber,
        });
        const url = await withR2(() =>
          getSignedUrl(client, command, { expiresIn: 3600 }),
        );
        parts.push({ partNumber, url });
      }
    }
    return {
      key: target.key,
      objectId: uploadId,
      uploadId,
      partSize: PART_SIZE,
      parts,
    };
  }

  async verifyUploadParts(
    target: UploadTarget,
    uploadId: string,
    parts: CompletedPart[],
    legacy = false,
  ): Promise<void> {
    if (!uploadId) mismatch();
    const digests = partDigests(target, parts);
    if (target.backend === 'local')
      return withLocalStorage(() =>
        verifyLocalParts(target, uploadId, digests, legacy),
      );
    return withR2(() =>
      verifyR2Parts(this.provider(target), target, uploadId, digests),
    );
  }

  async finalizeUpload(
    target: UploadTarget,
    uploadId: string,
    parts: CompletedPart[],
    legacy = false,
  ): Promise<void> {
    if (!uploadId) mismatch();
    const digests = partDigests(target, parts);
    if (target.backend === 'local')
      return withLocalStorage(() =>
        finishLocal(target, uploadId, digests, legacy),
      );
    return withR2(() =>
      finishR2(this.provider(target), target, uploadId, digests, legacy),
    );
  }

  /**
   * Directly upload a buffer (e.g. HLS manifest m3u8 or segment) to storage
   */
  async uploadDirectBuffer(
    key: string,
    buffer: Buffer,
    contentType = 'application/octet-stream',
  ): Promise<{ success: boolean; key: string }> {
    // 1. Always write locally for local streaming & caching
    try {
      const objectsDir = path.join(process.cwd(), 'storage_local', 'objects');
      if (!fs.existsSync(objectsDir)) {
        fs.mkdirSync(objectsDir, { recursive: true });
      }
      const localFilePath = path.join(objectsDir, key.replace(/[/\\]/g, '_'));
      fs.writeFileSync(localFilePath, buffer);
    } catch {
      this.logger.warn('Failed saving direct buffer locally');
      if (!this.isR2Enabled()) throw new StorageTransferError('unknown');
    }

    // 2. Upload to Cloudflare R2 if enabled
    if (this.isR2Enabled()) {
      try {
        const putCmd = new PutObjectCommand({
          Bucket: this.r2BucketName!,
          Key: key,
          Body: buffer,
          ContentType: contentType,
        });
        await this.s3Client!.send(putCmd);
        this.logger.log('Uploaded direct buffer to Cloudflare R2');
        return { success: true, key };
      } catch (r2Err: unknown) {
        this.logger.error('Cloudflare R2 direct buffer upload failed');
        throw StorageTransferError.fromProvider(r2Err, 'upload');
      }
    }

    return { success: true, key };
  }

  private async readOrigin(key: string) {
    let origin: RawOrigin | undefined;
    try {
      origin = await rawOrigin(this.db, key);
    } catch {
      throw new StorageTransferError('provider_unavailable');
    }
    if (
      origin?.backend === 'r2' &&
      (!this.isR2Enabled() || this.r2BucketName !== origin.bucket)
    ) {
      throw new StorageTransferError('configuration');
    }
    return origin;
  }

  /**
   * Retrieve an object from local storage or cloud and save it to a target local path
   */
  async downloadObjectToFile(
    key: string,
    targetPath: string,
    throwOnFailure = false,
  ): Promise<boolean> {
    try {
      const objectsDir = path.join(process.cwd(), 'storage_local', 'objects');
      const localFilePath = path.join(objectsDir, key.replace(/[/\\]/g, '_'));

      const origin = await this.readOrigin(key);
      if (
        origin?.backend !== 'r2' &&
        fs.existsSync(localFilePath) &&
        fs.statSync(localFilePath).size > 0
      ) {
        const destDir = path.dirname(targetPath);
        if (!fs.existsSync(destDir)) {
          fs.mkdirSync(destDir, { recursive: true });
        }
        fs.copyFileSync(localFilePath, targetPath);
        return true;
      }

      // If not locally on disk, download from Cloudflare R2
      if (origin?.backend !== 'local' && this.isR2Enabled()) {
        try {
          const getCmd = new GetObjectCommand({
            Bucket: origin?.bucket ?? this.r2BucketName!,
            Key: key,
          });
          const getRes = await this.s3Client!.send(getCmd);
          if (getRes.Body) {
            const destDir = path.dirname(targetPath);
            if (!fs.existsSync(destDir)) {
              fs.mkdirSync(destDir, { recursive: true });
            }
            const bytes = await getRes.Body.transformToByteArray();
            fs.writeFileSync(targetPath, Buffer.from(bytes));
            return true;
          }
          throw new StorageTransferError('unknown');
        } catch (err: unknown) {
          if (err instanceof StorageTransferError) throw err;
          throw StorageTransferError.fromProvider(err, 'download');
        }
      }
      throw new StorageTransferError('source_missing');
    } catch (err: unknown) {
      this.logger.warn('Storage download failed');
      if (!throwOnFailure) return false;
      throw err instanceof StorageTransferError
        ? err
        : new StorageTransferError('unknown');
    }
  }

  /**
   * Retrieve an object buffer from local storage or cloud
   */
  async getObjectBuffer(key: string): Promise<Buffer | null> {
    try {
      const objectsDir = path.join(process.cwd(), 'storage_local', 'objects');
      const localFilePath = path.join(objectsDir, key.replace(/[/\\]/g, '_'));

      const origin = await this.readOrigin(key);
      if (
        origin?.backend !== 'r2' &&
        fs.existsSync(localFilePath) &&
        fs.statSync(localFilePath).size > 0
      ) {
        return fs.readFileSync(localFilePath);
      }

      // Cloudflare R2 retrieval
      if (origin?.backend !== 'local' && this.isR2Enabled()) {
        try {
          const getCmd = new GetObjectCommand({
            Bucket: origin?.bucket ?? this.r2BucketName!,
            Key: key,
          });
          const getRes = await this.s3Client!.send(getCmd);
          if (getRes.Body) {
            const bytes = await getRes.Body.transformToByteArray();
            return Buffer.from(bytes);
          }
        } catch {
          this.logger.warn('R2 buffer download failed');
        }
      }
    } catch {
      this.logger.warn('Storage buffer read failed');
    }
    return null;
  }

  private apiBase() {
    const configured =
      this.configService.get<string>('app.apiUrl') ||
      this.configService.get<string>('NEXT_PUBLIC_API_URL');
    const port = this.configService.get<number>('port') || 8080;
    return (
      configured?.replace(/\/$/, '') || 'http://localhost:' + port + '/api/v1'
    );
  }

  rawRedirect(key: string, origin: RawOrigin | undefined): string | undefined {
    if (
      origin &&
      (origin.backend !== 'r2' || origin.bucket !== this.r2BucketName)
    )
      return undefined;
    const base =
      this.r2PublicUrl || this.configService.get<string>('storage.cdnUrl');
    if (!base || base.includes('placeholder')) return undefined;
    try {
      const url = new URL(base);
      if (
        url.protocol !== 'https:' ||
        url.username ||
        url.password ||
        url.search ||
        url.hash
      )
        return undefined;
      url.pathname = url.pathname.replace(/\/$/, '') + '/' + key;
      return url.href;
    } catch {
      return undefined;
    }
  }

  /**
   * Resolve public or signed CDN URL for HLS manifest playback
   */
  getPublicUrl(key: string): string {
    if (artifactKey(key)) return this.apiBase() + '/storage/hls/' + key;
    // Resolve the durable session at request time, including for legacy keys
    // whose bucket name happens to be "local" or "r2".
    if (isRawKey(key))
      return this.apiBase() + '/storage/stream?key=' + encodeURIComponent(key);
    if (this.r2PublicUrl && !this.r2PublicUrl.includes('placeholder')) {
      return `${this.r2PublicUrl.replace(/\/$/, '')}/${key}`;
    }

    const customCdn = this.configService.get<string>('storage.cdnUrl');
    if (customCdn && !customCdn.includes('placeholder')) {
      return `${customCdn.replace(/\/$/, '')}/${key}`;
    }

    const port = this.configService.get<number>('port') || 8080;
    if (key.endsWith('.m3u8')) {
      return `http://localhost:${port}/api/v1/storage/hls/${key}`;
    }
    return `http://localhost:${port}/api/v1/storage/stream?key=${encodeURIComponent(key)}`;
  }

  /**
   * Delete an object from cloud storage
   */
  async deleteObject(key: string): Promise<boolean> {
    try {
      if (this.isR2Enabled()) {
        try {
          const delCmd = new DeleteObjectCommand({
            Bucket: this.r2BucketName!,
            Key: key,
          });
          await this.s3Client!.send(delCmd);
        } catch (r2Err: unknown) {
          this.logger.warn(
            `Cloudflare R2 delete failed for ${key}: ${(r2Err as Error).message}`,
          );
        }
      }

      // Also clean up local file if present
      try {
        const objectsDir = path.join(process.cwd(), 'storage_local', 'objects');
        const localFilePath = path.join(objectsDir, key.replace(/[/\\]/g, '_'));
        if (fs.existsSync(localFilePath)) {
          fs.unlinkSync(localFilePath);
        }
      } catch {
        // Ignore local delete errors
      }

      return true;
    } catch (err: unknown) {
      this.logger.warn(
        `Storage delete failed for ${key}: ${(err as Error).message}`,
      );
      return false;
    }
  }
}
