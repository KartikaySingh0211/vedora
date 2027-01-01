import { createHash, randomUUID } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AllExceptionsFilter } from '../../utils/all-exceptions.filter';
import { StorageController } from './storage.controller';
import { StorageService, UPLOAD_PART_SIZE } from './storage.service';

describe('Recoverable multipart storage', () => {
  let root: string;
  let storage: StorageService;
  const local = {
    backend: 'local' as const,
    bucket: 'vedora-local',
    key: 'raw/local/' + randomUUID() + '.mp4',
    size: 3,
  };
  const remote = {
    backend: 'r2' as const,
    bucket: 'bucket',
    key: 'raw/r2/' + randomUUID() + '.mp4',
    size: 3,
  };
  const data = Buffer.from('abc');
  const sha = (value: Buffer) =>
    createHash('sha256').update(value).digest('hex');
  const parts = [{ PartNumber: 1, ETag: sha(data) }];
  const send = jest.fn();
  const db = {
    select: jest.fn().mockReturnThis(),
    from: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    limit: jest.fn(),
  };
  function origin(target: typeof local | typeof remote) {
    return {
      backend: target.backend,
      bucket: target.bucket,
      object_key: target.key,
    };
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'vedora-uploads-'));
    jest.spyOn(process, 'cwd').mockReturnValue(root);
    db.limit.mockReset().mockResolvedValue([origin(local)]);
    storage = new StorageService(new ConfigService(), db as never);
    send.mockReset();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  function put(
    uploadId: string,
    bytes = data,
    n = '1',
    key = local.key,
    bucketId = local.bucket,
  ) {
    const req = Object.assign(Readable.from([bytes]), { query: { bucketId } });
    const res = {
      setHeader: jest.fn(),
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    };
    return new StorageController({} as never).handleMockUpload(
      n,
      uploadId,
      key,
      res as never,
      req as never,
    );
  }

  function attachRemote() {
    Object.assign(storage, { s3Client: { send }, r2BucketName: remote.bucket });
  }

  it('pins PUTs to the session and makes duplicate chunks immutable', async () => {
    const id = await storage.createUpload(local);
    const signed = await storage.refreshUpload(local, id);
    const url = new URL(signed.parts[0].url);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      bucketId: local.bucket,
      uploadId: id,
      key: local.key,
      partNumber: '1',
    });
    await expect(put(id, data, '1', 'other')).rejects.toMatchObject({
      status: 409,
    });
    await expect(put(id, data, '1', local.key, 'other')).rejects.toMatchObject({
      status: 409,
    });
    await expect(put(id, data, '2')).rejects.toMatchObject({ status: 400 });
    await expect(put(id, Buffer.from('ab'))).rejects.toMatchObject({
      status: 409,
    });
    await expect(put('../other')).rejects.toMatchObject({ status: 400 });
    const results = await Promise.all([put(id), put(id)]);
    for (const result of results)
      expect((result as any).setHeader).toHaveBeenCalledWith(
        'ETag',
        '"' + sha(data) + '"',
      );
    await expect(put(id, Buffer.from('xyz'))).rejects.toMatchObject({
      status: 409,
    });
    await expect(
      storage.verifyUploadParts(local, id, [
        { PartNumber: 1, ETag: 'a'.repeat(64) },
      ]),
    ).rejects.toMatchObject({ status: 409 });
    await storage.verifyUploadParts(local, id, parts);
  });

  it('never promotes missing or reordered parts, verifies bytes and fences late writes', async () => {
    const target = { ...local, size: UPLOAD_PART_SIZE + data.length };
    const id = await storage.createUpload(target);
    const first = Buffer.alloc(UPLOAD_PART_SIZE, 23);
    const inventory = [
      { PartNumber: 1, ETag: sha(first) },
      { PartNumber: 2, ETag: sha(data) },
    ];
    await put(id, first);
    await expect(
      storage.finalizeUpload(target, id, [...inventory].reverse()),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      storage.finalizeUpload(target, id, inventory),
    ).rejects.toMatchObject({ status: 409 });
    expect(await storage.getObjectBuffer(target.key)).toBeNull();
    await put(id, data, '2');
    await storage.verifyUploadParts(target, id, inventory);
    await storage.finalizeUpload(target, id, inventory);
    expect(
      (await storage.getObjectBuffer(target.key))?.equals(
        Buffer.concat([first, data]),
      ),
    ).toBe(true);
    await expect(put(id, data, '2')).rejects.toMatchObject({ status: 409 });
    await storage.finalizeUpload(target, id, inventory);
    expect(
      readdirSync(join(root, 'storage_local', 'chunks', id, 'sealed')),
    ).toEqual([]);
  });

  it('retains sealed inputs through disk failure and rejects a corrupt final object on replay', async () => {
    const id = await storage.createUpload(local);
    await put(id);
    const objects = join(root, 'storage_local', 'objects');
    writeFileSync(objects, 'disk obstruction');
    await expect(
      storage.finalizeUpload(local, id, parts),
    ).rejects.toMatchObject({ status: 503 });
    expect(
      readFileSync(join(root, 'storage_local', 'chunks', id, 'sealed', '1')),
    ).toEqual(data);
    unlinkSync(objects);
    await storage.finalizeUpload(local, id, parts);
    expect(await storage.getObjectBuffer(local.key)).toEqual(data);
    writeFileSync(join(objects, local.key.replaceAll('/', '_')), 'xyz');
    await expect(
      storage.finalizeUpload(local, id, parts),
    ).rejects.toMatchObject({ status: 409 });
  });

  it('requires the exact legacy registry and content evidence, never mock timestamps', async () => {
    const chunks = join(root, 'storage_local', 'chunks');
    mkdirSync(chunks, { recursive: true });
    const id = 'vdr_upl_1234567890123_abcdef';
    const target = { ...local, key: 'raw/vedora-local/123-video.mp4' };
    writeFileSync(join(chunks, id + '_part_1'), data);
    const registry = join(chunks, 'registry.json');
    writeFileSync(registry, JSON.stringify({ [id]: target.key }));
    await expect(
      storage.verifyUploadParts(target, id, parts, true),
    ).rejects.toMatchObject({ status: 409 });
    writeFileSync(
      registry,
      JSON.stringify({ [id]: target.key, [target.key]: id }),
    );
    await expect(
      storage.verifyUploadParts(
        target,
        id,
        [{ PartNumber: 1, ETag: 'mock-etag-123' }],
        true,
      ),
    ).rejects.toMatchObject({ status: 400 });
    await storage.verifyUploadParts(target, id, parts, true);
    await storage.finalizeUpload(target, id, parts, true);
    db.limit.mockResolvedValue([origin(target)]);
    expect(await storage.getObjectBuffer(target.key)).toEqual(data);
  });

  it('never substitutes shadow copies or a different configured provider', async () => {
    const objects = join(root, 'storage_local', 'objects');
    mkdirSync(objects, { recursive: true });
    writeFileSync(join(objects, remote.key.replaceAll('/', '_')), data);
    db.limit.mockResolvedValue([origin(remote)]);
    expect(await storage.getObjectBuffer(remote.key)).toBeNull();
    expect(
      await storage.downloadObjectToFile(remote.key, join(root, 'copy')),
    ).toBe(false);
    await expect(storage.createUpload(remote)).rejects.toMatchObject({
      status: 503,
    });
    attachRemote();
    db.limit.mockResolvedValue([origin(local)]);
    expect(await storage.getObjectBuffer(local.key)).toBeNull();
    await expect(
      storage.createUpload({ ...remote, bucket: 'changed' }),
    ).rejects.toMatchObject({ status: 503 });
    expect(send).not.toHaveBeenCalled();
  });

  it('pins a legacy R2 source despite local shadows, flattened aliases, bucket drift and HLS fallback', async () => {
    attachRemote();
    Object.assign(storage, { r2PublicUrl: 'https://cdn.example.test' });
    const key = 'raw/bucket/12345-legacy.mp4';
    const row = { ...origin(remote), object_key: key };
    db.limit.mockResolvedValue([row]);
    const objects = join(root, 'storage_local', 'objects');
    mkdirSync(objects, { recursive: true });
    const alias = key.replaceAll('/', '_');
    writeFileSync(join(objects, alias), data);
    const controller = new StorageController(db as never, storage);
    const preview = async (name: string) => {
      const res = {
        setHeader: jest.fn(),
        status: jest.fn().mockReturnThis(),
        json: jest.fn(),
        redirect: jest.fn(),
      };
      await controller.handleStreamVideo(
        name,
        { headers: {} } as never,
        res as never,
      );
      return res;
    };
    expect((await preview(key)).redirect).toHaveBeenCalledWith(
      307,
      'https://cdn.example.test/' + key,
    );
    expect((await preview(alias)).status).toHaveBeenCalledWith(404);
    db.limit.mockClear();
    expect(
      (await preview('videos/' + randomUUID() + '/master.m3u8')).status,
    ).toHaveBeenCalledWith(404);
    expect(db.limit).not.toHaveBeenCalled();
    Object.assign(storage, { r2BucketName: 'different-bucket' });
    expect((await preview(key)).status).toHaveBeenCalledWith(404);
    expect(await storage.getObjectBuffer(key)).toBeNull();
    await expect(
      storage.downloadObjectToFile(key, join(root, 'copy'), true),
    ).rejects.toMatchObject({ reason: 'configuration' });
    expect(send).not.toHaveBeenCalled();
    db.limit.mockResolvedValue([row, row]);
    expect((await preview(key)).status).toHaveBeenCalledWith(503);
    db.limit.mockResolvedValue([]);
    expect((await preview(remote.key)).status).toHaveBeenCalledWith(503);
    expect(db.limit).toHaveBeenCalledWith(2);
  });

  it('refreshes a bound R2 URL without signing checksums for an empty body', async () => {
    const signer = new StorageService(
      new ConfigService({
        r2: {
          accountId: 'fixture',
          accessKeyId: 'fixture',
          secretAccessKey: 'fixture',
          bucketName: remote.bucket,
        },
      }),
    );
    const result = await signer.refreshUpload(remote, 'test-upload');
    const url = new URL(result.parts[0].url);
    expect(url.hostname + url.pathname).toMatch(
      /^bucket\.fixture\.r2\.cloudflarestorage\.com\//,
    );
    expect(url.pathname).toBe('/' + remote.key);
    expect(url.searchParams.get('uploadId')).toBe('test-upload');
    expect(url.searchParams.get('partNumber')).toBe('1');
    const names = [...url.searchParams.keys()].map((name) =>
      name.toLowerCase(),
    );
    expect(names).not.toContain('x-amz-checksum-crc32');
    expect(names).not.toContain('x-amz-sdk-checksum-algorithm');
  });

  it('recovers a lost Complete reply only with matching size, multipart digest and target metadata', async () => {
    attachRemote();
    const digest = createHash('md5').update(data).digest();
    const inventory = [{ PartNumber: 1, ETag: digest.toString('hex') }];
    const head = {
      ContentLength: data.length,
      ETag: createHash('md5').update(digest).digest('hex') + '-1',
      Metadata: {
        'vedora-target': sha(
          Buffer.from(JSON.stringify([remote.bucket, remote.key, remote.size])),
        ),
      },
    };
    const page = { Parts: [{ ...inventory[0], Size: data.length }] };
    send
      .mockRejectedValueOnce({ name: 'NotFound' })
      .mockResolvedValueOnce(page)
      .mockRejectedValueOnce(new Error('response lost'))
      .mockResolvedValueOnce(head)
      .mockResolvedValueOnce(head);
    await storage.finalizeUpload(remote, 'cloud-id', inventory);
    await storage.finalizeUpload(remote, 'cloud-id', inventory);
    expect(
      send.mock.calls.map(([command]) => command.constructor.name),
    ).toEqual([
      'HeadObjectCommand',
      'ListPartsCommand',
      'CompleteMultipartUploadCommand',
      'HeadObjectCommand',
      'HeadObjectCommand',
    ]);
    expect(send.mock.calls[2][0].input).toMatchObject({
      UploadId: 'cloud-id',
      Key: remote.key,
      Bucket: remote.bucket,
    });
    for (const invalid of [
      { ContentLength: 4 },
      { ETag: 'invalid' },
      { Metadata: {} },
    ]) {
      send.mockResolvedValueOnce({ ...head, ...invalid });
      await expect(
        storage.finalizeUpload(remote, 'cloud-id', inventory),
      ).rejects.toMatchObject({ status: 409 });
    }
    send.mockResolvedValueOnce({ ...page, UploadId: 'someone-else' });
    await expect(
      storage.verifyUploadParts(remote, 'cloud-id', inventory),
    ).rejects.toMatchObject({ status: 409 });
  });

  it('keeps upload query and provider failure details out of logs and response paths', () => {
    const logger = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const route = '/api/v1/storage/mock-upload';
    const request = {
      method: 'PUT',
      url: route + '?uploadId=private-id&X-Amz-Signature=private-signature',
      headers: {},
    };
    const response = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    new AllExceptionsFilter().catch(new Error('private-id'), {
      switchToHttp: () => ({
        getRequest: () => request,
        getResponse: () => response,
      }),
    } as never);
    expect(response.json).toHaveBeenCalledWith(
      expect.objectContaining({ path: route, statusCode: 500 }),
    );
    expect(
      JSON.stringify([logger.mock.calls, response.json.mock.calls]),
    ).not.toContain('private-');
  });
});
