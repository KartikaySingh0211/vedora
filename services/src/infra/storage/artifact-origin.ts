import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { and, eq } from 'drizzle-orm';
import type { DrizzleDb } from '../../database/database.module';
import {
  artifact_generations as generations,
  artifact_objects as objects,
  videos,
} from '../../database/schema';

export type ArtifactOrigin = Pick<
  typeof generations.$inferSelect,
  'backend' | 'bucket'
>;

const uuid = '[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}';
const prefix = new RegExp('^videos/(' + uuid + ')/(' + uuid + ')/(.+)$');
const component = /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/;

export function artifactKey(key: string) {
  const parts = prefix.exec(key);
  if (!parts || !parts[3].split('/').every((part) => component.test(part)))
    return null;
  return { video: parts[1], generation: parts[2], relative: parts[3] };
}

// Reserve the legacy flat spelling of generation keys too. Otherwise a stale
// shadow in storage_local/objects could bypass the published object lookup.
const generationAlias = new RegExp('^videos_' + uuid + '_' + uuid + '_', 'i');
export function isGenerationAlias(key: string) {
  return generationAlias.test(key.replace(/[/\\]/g, '_'));
}

export function artifactMime(key: string) {
  if (key.endsWith('.m3u8')) return 'application/vnd.apple.mpegurl';
  if (key.endsWith('.ts')) return 'video/mp2t';
  return 'application/octet-stream';
}

// A separate namespace keeps staging out of the legacy flat-file handler.
// Hash the whole path to prevent case folding and separator aliases on Windows.
export function artifactFile(key: string) {
  const id = createHash('sha256').update(key).digest('hex');
  return join(
    process.cwd(),
    'storage_local',
    'generations',
    id.slice(0, 2),
    id,
  );
}

export async function writeImmutable(key: string, bytes: Buffer) {
  const file = artifactFile(key);
  await mkdir(dirname(file), { recursive: true });
  const temp = file + '.' + randomUUID();
  try {
    await writeFile(temp, bytes, { flag: 'wx', flush: true });
    // Publish an entire, closed file without overwriting any previous write.
    await link(temp, file);
  } finally {
    await unlink(temp).catch(() => undefined);
  }
}

// Resolve the public pointer and this exact object in a single DB snapshot.
// A generation UUID is an identifier, never an authorization token.
export async function publishedObject(db: DrizzleDb, key: string) {
  const parsed = artifactKey(key);
  if (!parsed) return undefined;
  const { video, generation, relative } = parsed;
  const [asset] = await db
    .select({
      backend: generations.backend,
      bucket: generations.bucket,
      size: objects.size,
      sha256: objects.sha256,
    })
    .from(generations)
    .innerJoin(videos, eq(videos.id, generations.video_id))
    .innerJoin(objects, eq(objects.generation_id, generations.id))
    .where(
      and(
        eq(videos.id, video),
        eq(generations.id, generation),
        eq(generations.state, 'published'),
        eq(generations.attempt, videos.attempt),
        eq(videos.status, 'ready'),
        eq(videos.master_m3u8_key, `videos/${video}/${generation}/master.m3u8`),
        eq(objects.relative_path, relative),
      ),
    )
    .limit(1);
  return asset;
}
