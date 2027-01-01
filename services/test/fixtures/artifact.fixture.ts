import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  artifact_generations,
  artifact_objects,
  videos,
} from '../../src/database/schema';

export const generationId = 'ad8b7504-863b-4ec0-842b-38c23623b135';

// Existing worker specs control the claim and final video CAS through their
// own mock. Supply intermediate inventory calls separately so they cannot
// consume mock responses intended for those two writes. SQL guard semantics
// are exercised against real PostgreSQL by job-lifecycle.e2e-spec.
export function withPublication(db: any) {
  const assets: unknown[] = [];
  const chain = {
    where: jest.fn().mockReturnThis(),
    returning: jest.fn().mockResolvedValue([{ id: generationId }]),
  };
  const tx = {
    select: () => ({
      from: (table: unknown) => ({
        where: () => ({
          for: async () =>
            table === artifact_objects ? assets : [{ id: 'video' }],
        }),
      }),
    }),
    insert: (table: unknown) => ({
      values: (rows: unknown[]) => {
        if (table === artifact_generations) return chain;
        expect(table).toBe(artifact_objects);
        assets.push(...rows);
        return Promise.resolve();
      },
    }),
    update: (table: unknown) => ({
      set: (fields: Record<string, unknown>) => {
        if (
          table === videos &&
          (fields.status === 'ready' || fields.status === 'failed')
        )
          return db.update(table).set(fields);
        return chain;
      },
    }),
  };
  db.transaction = jest.fn((work: (tx: unknown) => unknown) => work(tx));
}

// Deliberately list master first. The worker must order uploads independently.
export async function renderFixture({ outputDir }: { outputDir: string }) {
  const master =
    '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2928000\n720p/index.m3u8\n';
  const files = [
    ['master.m3u8', master],
    [
      '720p/index.m3u8',
      '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nsegment_000.ts\n#EXT-X-ENDLIST\n',
    ],
    ['720p/segment_000.ts', 'segment'],
  ];
  const generatedFiles = files.map(([relativePath, body]) => {
    const absolutePath = join(outputDir, relativePath);
    mkdirSync(dirname(absolutePath), { recursive: true });
    writeFileSync(absolutePath, body);
    return {
      relativePath,
      absolutePath,
      sizeBytes: Buffer.byteLength(body),
      contentType: relativePath.endsWith('.ts')
        ? 'video/mp2t'
        : 'application/vnd.apple.mpegurl',
    };
  });
  return {
    masterPlaylistPath: generatedFiles[0].absolutePath,
    masterPlaylistContent: master,
    generatedFiles,
    totalTranscodedBytes: generatedFiles.reduce(
      (acc, item) => acc + BigInt(item.sizeBytes),
      0n,
    ),
    probedDuration: 20,
  };
}
