import { BadRequestException, HttpException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { Readable } from 'node:stream';
import {
  mismatch,
  partLength,
  unavailable,
  type UploadTarget,
} from './multipart';

function chunks() {
  return path.join(process.cwd(), 'storage_local', 'chunks');
}

function directory(uploadId: string) {
  if (
    typeof uploadId !== 'string' ||
    !/^vdr_upl_[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(uploadId)
  )
    throw new BadRequestException('Invalid local upload');
  return path.join(chunks(), uploadId);
}

function code(error: unknown) {
  return (error as NodeJS.ErrnoException)?.code;
}

export async function withLocalStorage<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof HttpException) throw error;
    if (code(error) === 'ENOENT' || error instanceof SyntaxError) mismatch();
    unavailable();
  }
}

export async function createLocal(target: UploadTarget) {
  const uploadId = 'vdr_upl_' + randomUUID();
  const dir = directory(uploadId);
  await fs.mkdir(path.join(dir, 'incoming'), { recursive: true });
  await fs.writeFile(path.join(dir, 'target.json'), JSON.stringify(target), {
    flag: 'wx',
    flush: true,
  });
  return uploadId;
}

async function readTarget(uploadId: string) {
  const file = path.join(directory(uploadId), 'target.json');
  const result = JSON.parse(await fs.readFile(file, 'utf8')) as UploadTarget;
  if (result?.backend !== 'local') mismatch();
  return result;
}

export async function verifyLocalTarget(
  target: UploadTarget,
  uploadId: string,
) {
  const saved = await readTarget(uploadId);
  if (
    saved.key !== target.key ||
    saved.bucket !== target.bucket ||
    saved.size !== target.size
  )
    mismatch();
}

function digest(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex');
}

// A closed, complete part becomes visible in one no-clobber operation. A retry
// can replay identical bytes but cannot change evidence under an assembler.
export async function receivePart(
  uploadId: string,
  key: string,
  bucket: unknown,
  partNumber: string,
  body: Readable,
) {
  return withLocalStorage(async () => {
    const target = await readTarget(uploadId);
    if (target.key !== key || target.bucket !== bucket) mismatch();
    if (typeof partNumber !== 'string' || !/^[1-9]\d{0,4}$/.test(partNumber))
      throw new BadRequestException('Invalid part number');
    const expected = partLength(target.size, Number(partNumber));
    const dir = directory(uploadId);
    const temp = path.join(dir, randomUUID() + '.part');
    const destination = path.join(dir, 'incoming', partNumber);
    const hash = createHash('sha256');
    let size = 0;
    const file = await fs.open(temp, 'wx');
    try {
      try {
        for await (const chunk of body as AsyncIterable<Buffer>) {
          size += chunk.length;
          if (size > expected) mismatch();
          hash.update(chunk);
          await file.writeFile(chunk);
        }
        if (size !== expected) mismatch();
        await file.sync();
      } finally {
        await file.close();
      }
      const tag = hash.digest('hex');
      try {
        await fs.link(temp, destination);
      } catch (error) {
        if (code(error) !== 'EEXIST') throw error;
        if (digest(await fs.readFile(destination)) !== tag) mismatch();
      }
      return '"' + tag + '"';
    } finally {
      await fs.unlink(temp).catch(() => undefined);
    }
  });
}

async function exists(file: string) {
  try {
    await fs.stat(file);
    return true;
  } catch (error) {
    if (code(error) === 'ENOENT') return false;
    throw error;
  }
}

// Re-read each exact part boundary on recovery, including after successful
// rename followed by a lost database acknowledgement or partial cleanup.
async function verifyObject(file: string, size: number, digests: string[]) {
  const object = await fs.open(file, 'r');
  try {
    if ((await object.stat()).size !== size) mismatch();
    for (const [index, tag] of digests.entries()) {
      const bytes = Buffer.allocUnsafe(partLength(size, index + 1));
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await object.read(
          bytes,
          offset,
          bytes.length - offset,
        );
        if (!bytesRead) mismatch();
        offset += bytesRead;
      }
      if (digest(bytes) !== tag) mismatch();
    }
  } finally {
    await object.close();
  }
}

async function freeze(dir: string, count: number) {
  const incoming = path.join(dir, 'incoming');
  const sealed = path.join(dir, 'sealed');
  if (!(await exists(sealed))) {
    // Only immutable parts exist here. Leave the directory writable if
    // any are missing. Renaming fences even already in-flight PUTs.
    const names = new Set(await fs.readdir(incoming));
    if (names.size !== count) mismatch();
    for (let i = 1; i <= count; i++) if (!names.has(String(i))) mismatch();
    await fs.rename(incoming, sealed);
  }
  return Array.from({ length: count }, (_, index) =>
    path.join(sealed, String(index + 1)),
  );
}

async function legacyParts(
  uploadId: string,
  target: UploadTarget,
  count: number,
) {
  // Pre-session writes are no longer accepted. Never infer ownership from a
  // filename or timestamp, or accept the old non-content-based mock ETags.
  if (!/^vdr_upl_\d{10,16}_[a-z0-9]{1,7}$/.test(uploadId)) mismatch();
  const registry = JSON.parse(
    await fs.readFile(path.join(chunks(), 'registry.json'), 'utf8'),
  ) as Record<string, string>;
  if (registry?.[target.key] !== uploadId || registry[uploadId] !== target.key)
    mismatch();
  return Array.from({ length: count }, (_, index) =>
    path.join(chunks(), uploadId + '_part_' + (index + 1)),
  );
}

export async function finishLocal(
  target: UploadTarget,
  uploadId: string,
  digests: string[],
  legacy: boolean,
) {
  const objects = path.join(process.cwd(), 'storage_local', 'objects');
  const destination = path.join(objects, target.key.replace(/[/\\]/g, '_'));
  if (!legacy) await verifyLocalTarget(target, uploadId);
  const inputs = legacy
    ? await legacyParts(uploadId, target, digests.length)
    : await freeze(directory(uploadId), digests.length);
  if (!(await exists(destination))) {
    await fs.mkdir(objects, { recursive: true });
    const temp = path.join(objects, randomUUID() + '.partial');
    const output = await fs.open(temp, 'wx');
    try {
      try {
        for (const [index, part] of inputs.entries()) {
          const bytes = await fs.readFile(part);
          if (
            bytes.length !== partLength(target.size, index + 1) ||
            digest(bytes) !== digests[index]
          )
            mismatch();
          await output.writeFile(bytes);
        }
        await output.sync();
      } finally {
        await output.close();
      }
      await fs.rename(temp, destination);
    } finally {
      await fs.unlink(temp).catch(() => undefined);
    }
  }
  await verifyObject(destination, target.size, digests);
  // Leftovers are harmless and recoverable after a crash. Never delete a
  // source before both promotion and read-back have succeeded.
  for (const part of inputs) await fs.unlink(part).catch(() => undefined);
}

export async function verifyLocalParts(
  target: UploadTarget,
  uploadId: string,
  digests: string[],
  legacy: boolean,
) {
  if (!legacy) await verifyLocalTarget(target, uploadId);
  const inputs = legacy
    ? await legacyParts(uploadId, target, digests.length)
    : digests.map((_, i) =>
        path.join(directory(uploadId), 'incoming', String(i + 1)),
      );
  for (const [index, part] of inputs.entries()) {
    const bytes = await fs.readFile(part);
    if (
      bytes.length !== partLength(target.size, index + 1) ||
      digest(bytes) !== digests[index]
    )
      mismatch();
  }
}
