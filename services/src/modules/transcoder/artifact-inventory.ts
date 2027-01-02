import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { artifact_objects } from '../../database/schema';
import type { TranscoderWebhookDto } from './dto/transcoder-webhook.dto';
import type { GeneratedFileMeta } from './ffmpeg.service';

export type Asset = Omit<typeof artifact_objects.$inferSelect, 'generation_id'>;
export type Receipt = TranscoderWebhookDto & {
  receiptVersion: 1;
  masterKey: string;
  generationId: string;
  inventorySha256: string;
};

const digest = (bytes: Buffer | string) =>
  createHash('sha256').update(bytes).digest('hex');

export function inventoryDigest(assets: readonly Asset[]) {
  const sorted = [...assets].sort((a, b) =>
    a.relative_path === b.relative_path
      ? 0
      : a.relative_path < b.relative_path
        ? -1
        : 1,
  );
  return digest(
    JSON.stringify(
      sorted.map(({ relative_path, size, sha256 }) => [
        relative_path,
        size.toString(),
        sha256,
      ]),
    ),
  );
}

// The outcome is evaluated separately: both a signed failure and a completion
// must name the same expected generation, inventory and result fields.
export function receiptDigest(dto: Receipt) {
  return digest(
    JSON.stringify([
      dto.receiptVersion,
      dto.videoId,
      dto.attempt,
      dto.generationId,
      dto.masterKey,
      dto.totalDuration,
      dto.renditions,
      dto.transcodedSize,
      dto.inventorySha256,
    ]),
  );
}

function invalid(): never {
  throw new Error('Invalid HLS inventory');
}

export function verifyAsset(asset: Asset, bytes: Buffer) {
  if (
    !bytes.length ||
    BigInt(bytes.length) !== asset.size ||
    digest(bytes) !== asset.sha256
  )
    invalid();
}

// Only the VOD subset emitted by the transcoder is publishable. Reject
// alternative URI attributes (keys, maps, external audio, etc.) rather than
// letting a player dereference data outside the generation.
function references(bytes: Buffer, master: boolean): string[] {
  const lines = new TextDecoder('utf8', { fatal: true })
    .decode(bytes)
    .split(/\r?\n/);
  if (lines.shift() !== '#EXTM3U') invalid();
  const names: string[] = [];
  let pending = false;
  let ended = false;
  for (const line of lines) {
    if (!line) continue;
    if (ended || line !== line.trim() || /[\0\r]/.test(line)) invalid();
    // FFmpeg emits descriptive comments. Keep URI-bearing directives and
    // unrecognized EXT tags subject to the strict playlist grammar below.
    if (line.startsWith('# ') && !/URI\s*=/i.test(line)) continue;
    if (pending) {
      if (
        master
          ? !/^[a-zA-Z0-9_-]+\/index\.m3u8$/.test(line)
          : !/^[a-zA-Z0-9_-]+\.ts$/.test(line)
      )
        invalid();
      names.push(line);
      pending = false;
    } else if (
      /^#EXT-X-VERSION:\d+$/.test(line) ||
      line === '#EXT-X-INDEPENDENT-SEGMENTS'
    ) {
      continue;
    } else if (master) {
      if (!line.startsWith('#EXT-X-STREAM-INF:') || /URI\s*=/i.test(line))
        invalid();
      pending = true;
    } else if (/^#EXTINF:\d+(?:\.\d+)?,.*$/.test(line)) {
      pending = true;
    } else if (line === '#EXT-X-ENDLIST') {
      ended = true;
    } else if (
      !/^#EXT-X-(?:TARGETDURATION:\d+|MEDIA-SEQUENCE:\d+|PLAYLIST-TYPE:VOD)$/.test(
        line,
      )
    )
      invalid();
  }
  if (
    pending ||
    (!master && !ended) ||
    !names.length ||
    new Set(names).size !== names.length
  )
    invalid();
  return names;
}

export function validateGraph(
  assets: readonly Asset[],
  manifests: Map<string, Buffer>,
  renditions: string[],
) {
  const master = manifests.get('master.m3u8');
  if (!master) invalid();
  const variants = references(master, true);
  const expected = new Set(['master.m3u8']);
  if (variants.length !== renditions.length) invalid();
  variants.forEach((path, index) => {
    const name = renditions[index];
    const playlist = manifests.get(path);
    if (!playlist || path !== name + '/index.m3u8') invalid();
    expected.add(path);
    for (const leaf of references(playlist, false))
      expected.add(name + '/' + leaf);
  });
  for (const asset of assets)
    if (!expected.delete(asset.relative_path)) invalid();
  if (expected.size) invalid();
}

// Hash one file at a time. Only playlists stay in memory for graph validation.
export async function buildInventory(
  files: GeneratedFileMeta[],
  renditions: string[],
) {
  const assets: Asset[] = [];
  const manifests = new Map<string, Buffer>();
  for (const file of files) {
    const bytes = await readFile(file.absolutePath);
    if (!bytes.length || bytes.length !== file.sizeBytes) invalid();
    assets.push({
      relative_path: file.relativePath,
      size: BigInt(bytes.length),
      sha256: digest(bytes),
    });
    if (file.relativePath.endsWith('.m3u8'))
      manifests.set(file.relativePath, bytes);
  }
  validateGraph(assets, manifests, renditions);
  return assets;
}

export function dependencyOrder(name: string) {
  if (name === 'master.m3u8') return 2;
  return name.endsWith('.m3u8') ? 1 : 0;
}
