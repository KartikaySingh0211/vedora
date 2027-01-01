import { HttpException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import {
  CompleteMultipartUploadCommand,
  HeadObjectCommand,
  ListPartsCommand,
  type ListPartsCommandOutput,
  type S3Client,
} from '@aws-sdk/client-s3';
import {
  mismatch,
  partLength,
  unavailable,
  type UploadTarget,
} from './multipart';

export function targetDigest({ bucket, key, size }: UploadTarget) {
  return createHash('sha256')
    .update(JSON.stringify([bucket, key, size]))
    .digest('hex');
}

export async function withR2<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof HttpException) throw error;
    if (
      [
        'InvalidPart',
        'InvalidPartOrder',
        'EntityTooSmall',
        'NoSuchUpload',
      ].includes((error as Error)?.name)
    )
      mismatch();
    unavailable();
  }
}

export async function verifyR2Parts(
  client: S3Client,
  target: UploadTarget,
  uploadId: string,
  digests: string[],
) {
  let marker: string | undefined;
  let index = 0;
  do {
    const page: ListPartsCommandOutput = await client.send(
      new ListPartsCommand({
        Bucket: target.bucket,
        Key: target.key,
        UploadId: uploadId,
        PartNumberMarker: marker,
      }),
    );
    if (
      (page.Key !== undefined && page.Key !== target.key) ||
      (page.Bucket !== undefined && page.Bucket !== target.bucket) ||
      (page.UploadId !== undefined && page.UploadId !== uploadId)
    )
      mismatch();
    for (const part of page.Parts ?? []) {
      if (
        index >= digests.length ||
        part.PartNumber !== index + 1 ||
        part.Size !== partLength(target.size, index + 1) ||
        part.ETag?.replace(/^"([^"]+)"$/, '$1') !== digests[index]
      )
        mismatch();
      index++;
    }
    if (!page.IsTruncated) break;
    if (
      !page.Parts?.length ||
      !page.NextPartNumberMarker ||
      page.NextPartNumberMarker === marker
    )
      unavailable();
    marker = page.NextPartNumberMarker;
  } while (marker);
  if (index !== digests.length) mismatch();
}

// R2's multipart ETag is a composite MD5, not the MD5 of the video. Check
// the ordered part digests AND the exact size and immutable target binding.
async function verifiedHead(
  client: S3Client,
  target: UploadTarget,
  digests: string[],
  legacy: boolean,
) {
  const command = new HeadObjectCommand({
    Bucket: target.bucket,
    Key: target.key,
  });
  try {
    const result = await client.send(command);
    const composite = createHash('md5');
    for (const tag of digests) composite.update(Buffer.from(tag, 'hex'));
    const expected = composite.digest('hex') + '-' + digests.length;
    if (
      result.ContentLength !== target.size ||
      result.ETag?.replace(/^"([^"]+)"$/, '$1') !== expected ||
      (!legacy && result.Metadata?.['vedora-target'] !== targetDigest(target))
    )
      mismatch();
    return true;
  } catch (error) {
    const failure = error as {
      name?: string;
      $metadata?: { httpStatusCode?: number };
    };
    if (
      failure?.name === 'NotFound' ||
      failure?.name === 'NoSuchKey' ||
      (failure?.$metadata?.httpStatusCode === 404 &&
        failure.name !== 'NoSuchBucket')
    )
      return false;
    throw error;
  }
}

export async function finishR2(
  client: S3Client,
  target: UploadTarget,
  uploadId: string,
  digests: string[],
  legacy: boolean,
) {
  if (await verifiedHead(client, target, digests, legacy)) return;
  try {
    await verifyR2Parts(client, target, uploadId, digests);
    const result = await client.send(
      new CompleteMultipartUploadCommand({
        Bucket: target.bucket,
        Key: target.key,
        UploadId: uploadId,
        MultipartUpload: {
          Parts: digests.map((tag, index) => ({
            PartNumber: index + 1,
            ETag: '"' + tag + '"',
          })),
        },
      }),
    );
    if (
      (result.Key !== undefined && result.Key !== target.key) ||
      (result.Bucket !== undefined && result.Bucket !== target.bucket)
    )
      mismatch();
  } catch (error) {
    // A timeout or concurrent completion can consume the provider upload.
    // Only a verified object can turn that uncertain result into success.
    if (error instanceof HttpException) throw error;
    if (await verifiedHead(client, target, digests, legacy)) return;
    throw error;
  }
  if (!(await verifiedHead(client, target, digests, legacy))) unavailable();
}
