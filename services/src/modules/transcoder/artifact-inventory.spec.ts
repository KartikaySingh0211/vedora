import { FfmpegService, STANDARD_RENDITION_LADDER } from './ffmpeg.service';
import {
  validateGraph,
  type Asset,
  inventoryDigest,
} from './artifact-inventory';
import { StorageService } from '../../infra/storage/storage.service';
import { ConfigService } from '@nestjs/config';

describe('Goal 1.3 C artifact publication', () => {
  const master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\n720p/index.m3u8\n';
  const variant =
    '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\npart.ts\n#EXT-X-ENDLIST\n';
  const assets: Asset[] = [
    'master.m3u8',
    '720p/index.m3u8',
    '720p/part.ts',
  ].map((relative_path) => ({
    relative_path,
    size: 1n,
    sha256: 'a'.repeat(64),
  }));
  const check = (root = master, child = variant, list = assets) =>
    validateGraph(
      list,
      new Map([
        ['master.m3u8', Buffer.from(root)],
        ['720p/index.m3u8', Buffer.from(child)],
      ]),
      ['720p'],
    );
  it('accepts a real worker-generated master with its matching media graph', () => {
    const ffmpeg = new FfmpegService(new ConfigService());
    const generated = ffmpeg.buildMasterPlaylistContent([
      STANDARD_RENDITION_LADDER['720p'],
    ]);
    expect(() => check(generated)).not.toThrow();
  });
  it('requires closed dependency graphs and canonical inventory independent of SQL row order', () => {
    expect(() => check()).not.toThrow();
    expect(inventoryDigest(assets)).toEqual(
      inventoryDigest([...assets].reverse()),
    );
    expect(() => check(master, variant, assets.slice(0, 2))).toThrow();
    expect(() => check(master, variant, [...assets, assets[0]])).toThrow();
    expect(() =>
      check(master, variant, [
        ...assets,
        { ...assets[2], relative_path: 'unused.ts' },
      ]),
    ).toThrow();
    expect(() => check(master.replace('720p', '360p'))).toThrow();
    expect(() =>
      check(master, variant.replace('#EXT-X-ENDLIST', '')),
    ).toThrow();
    expect(() =>
      check(
        master,
        variant.replace(
          '#EXTINF',
          '#EXT-X-KEY:METHOD=AES-128,URI="key"\n#EXTINF',
        ),
      ),
    ).toThrow();
  });
  it.each([
    '../part.ts',
    '/part.ts',
    '//other.test/part.ts',
    'https://other.test/part.ts',
    'part.ts?x=1',
    '%2e%2e/part.ts',
    'dir\\part.ts',
  ])('rejects unsafe dependency %s', (name) => {
    expect(() => check(master, variant.replace('part.ts', name))).toThrow();
  });
  it.each([
    ['public', true],
    ['private', false],
    ['', true],
  ] as const)(
    'blocks R2 publication without distinct verified bucket (%s,%s)',
    (artifactBucket, artifactBucketPrivate) => {
      const service = new StorageService(
        new ConfigService({
          r2: {
            accountId: 'test',
            accessKeyId: 'test',
            secretAccessKey: 'test',
            bucketName: 'public',
            artifactBucket,
            artifactBucketPrivate,
          },
        }),
      );
      expect(() => service.artifactOrigin()).toThrow();
    },
  );
});
