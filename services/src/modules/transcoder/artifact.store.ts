import type { ArtifactOrigin } from '../../infra/storage/storage.service';
import {
  inventoryDigest,
  receiptDigest,
  type Receipt,
} from './artifact-inventory';
import { callbackGuard, terminalFields, workerGuard } from './job-lifecycle';
import { TranscodeFailure } from './retry-policy';
import { and, eq, gt, isNull, lte, or, sql } from 'drizzle-orm';
import type { DrizzleDb } from '../../database/database.module';
import {
  artifact_generations as generations,
  artifact_objects as objects,
  cleanup_intents as intents,
  videos,
} from '../../database/schema';

type Tx = Parameters<Parameters<DrizzleDb['transaction']>[0]>[0];
type Generation = Pick<
  typeof generations.$inferSelect,
  'video_id' | 'attempt' | 'backend' | 'bucket'
>;
type Asset = Omit<typeof objects.$inferSelect, 'generation_id'>;
type Intent = Pick<
  typeof intents.$inferInsert,
  'video_id' | 'backend' | 'bucket' | 'object_key' | 'due_at'
>;

// Stage a new inventory for every execution, never reuse an attempt as a
// generation. Prefix: videos/{video_id}/{generation_id}/. No ready transition.
export async function stageGeneration(
  tx: Tx,
  input: Generation,
  assets: readonly Asset[],
): Promise<string> {
  const { video_id, attempt, backend, bucket } = input;
  if (!assets.some((asset) => asset.relative_path === 'master.m3u8'))
    throw new Error('Generation requires a master manifest');
  const [video] = await tx
    .select({ id: videos.id })
    .from(videos)
    .where(and(eq(videos.id, video_id), eq(videos.attempt, attempt)))
    .for('update');
  if (!video) throw new Error('Video attempt unavailable');
  const [generation] = await tx
    .insert(generations)
    .values({ video_id, attempt, backend, bucket })
    .returning({ id: generations.id });
  // Bound SQL parameter counts even for long, multi-resolution videos.
  for (let offset = 0; offset < assets.length; offset += 1000) {
    await tx.insert(objects).values(
      assets
        .slice(offset, offset + 1000)
        .map(({ relative_path, size, sha256 }) => ({
          generation_id: generation.id,
          relative_path,
          size,
          sha256,
        })),
    );
  }
  return generation.id;
}

// Caller holds the owner and video locks through DELETE RETURNING. Copy every
// generation in a set operation so even a large inventory uses bounded query
// parameters. Keep the session itself for multipart reconciliation.
export async function captureDeletion(
  tx: Tx,
  videoId: string,
  userId: string,
  unverifiedMembership: boolean,
): Promise<boolean> {
  const result = await tx.execute(sql`
    WITH target AS (
      SELECT v.id, v.user_id, v.playlist_id, v.storage_key, v.bucket_id,
             v.master_m3u8_key, s.backend AS raw_backend
      FROM videos v
      LEFT JOIN upload_sessions s
        ON s.video_id = v.id AND s.user_id = v.user_id
       AND s.object_key = v.storage_key AND s.bucket = v.bucket_id
       AND s.expected_size = v.size
       AND s.bucket ~ '^[a-zA-Z0-9_.-]+$'
       AND s.object_key ~ '^[a-zA-Z0-9_./-]+$'
      WHERE v.id = ${videoId} AND v.user_id = ${userId}
    ), artifacts AS (
      SELECT g.video_id, g.backend, g.bucket,
             'videos/' || g.video_id || '/' || g.id || '/' || o.relative_path AS object_key
      FROM target v
      JOIN artifact_generations g ON g.video_id = v.id
      JOIN artifact_objects o ON o.generation_id = g.id
    ), inventory AS (
      INSERT INTO cleanup_intents (video_id, backend, bucket, object_key)
      SELECT video_id, backend, bucket, object_key FROM artifacts
      UNION ALL
      SELECT id, raw_backend, bucket_id, storage_key FROM target WHERE raw_backend IS NOT NULL
      ON CONFLICT (backend, bucket, object_key) WHERE completed_at IS NULL
      -- Skip same-video repeats entirely. Return a conflicting owner even
      -- when its insert committed after our snapshot. The caller rolls the
      -- transaction back on conflict, preserving the original claim.
      DO UPDATE SET video_id = cleanup_intents.video_id
      WHERE cleanup_intents.video_id <> EXCLUDED.video_id
      RETURNING video_id
    ), evidence AS (
      SELECT v.*,
        v.raw_backend IS NULL AND (v.storage_key IS NOT NULL OR v.bucket_id IS NOT NULL)
          AS unknown_raw,
        v.master_m3u8_key IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM artifacts a WHERE a.object_key = v.master_m3u8_key
        ) AS unknown_master
      FROM target v
    ), review AS (
      INSERT INTO video_deletion_reviews (
        video_id, user_id, playlist_id, bucket_id, storage_key, master_m3u8_key,
        membership_unverified, storage_unverified
      )
      SELECT id, user_id, playlist_id,
        CASE WHEN unknown_raw AND bucket_id ~ '^[a-zA-Z0-9_.-]+$' THEN bucket_id END,
        CASE WHEN unknown_raw AND storage_key ~ '^[a-zA-Z0-9_./-]+$' THEN storage_key END,
        CASE WHEN unknown_master AND master_m3u8_key ~ '^[a-zA-Z0-9_./-]+$' THEN master_m3u8_key END,
        ${unverifiedMembership}, unknown_raw OR unknown_master
      FROM evidence
      WHERE ${unverifiedMembership} OR unknown_raw OR unknown_master
    )
    SELECT 1 FROM inventory WHERE video_id <> ${videoId} LIMIT 1
  `);
  return result.rows.length === 0;
}

// Record known object identity before deletion. This is neither authorization
// to delete nor proof that any object is absent.
export async function enqueueCleanup(tx: Tx, input: Intent): Promise<boolean> {
  const { video_id, backend, bucket, object_key, due_at } = input;
  // Serialize intent creation with promotion. A deleted video leaves no
  // parent lock, but it also cannot be promoted.
  await tx
    .select({ id: videos.id })
    .from(videos)
    .where(eq(videos.id, video_id))
    .for('update');
  const [created] = await tx
    .insert(intents)
    .values({ video_id, backend, bucket, object_key, due_at })
    .onConflictDoNothing()
    .returning({ id: intents.id });
  return Boolean(created);
}

// Lock before sampling the database clock so a wait cannot consume a new lease
// or allow a stale completion to pass its expiry check.
async function lockIntent(tx: Tx, id: string): Promise<boolean> {
  const [locked] = await tx
    .select({ id: intents.id })
    .from(intents)
    .where(eq(intents.id, id))
    .for('update');
  return Boolean(locked);
}

export async function claimCleanup(
  tx: Tx,
  id: string,
  version: number,
): Promise<number | null> {
  if (!(await lockIntent(tx, id))) return null;
  const [claim] = await tx
    .update(intents)
    .set({
      version: sql`${intents.version} + 1`,
      lease_until: sql`clock_timestamp() + interval '60 seconds'`,
    })
    .where(
      and(
        eq(intents.id, id),
        eq(intents.version, version),
        isNull(intents.completed_at),
        lte(intents.due_at, sql`clock_timestamp()`),
        or(
          isNull(intents.lease_until),
          lte(intents.lease_until, sql`clock_timestamp()`),
        ),
      ),
    )
    .returning({ version: intents.version });
  return claim?.version ?? null;
}

export async function completeCleanup(
  tx: Tx,
  id: string,
  version: number,
): Promise<boolean> {
  if (!(await lockIntent(tx, id))) return false;
  const [completed] = await tx
    .update(intents)
    .set({ completed_at: sql`clock_timestamp()`, lease_until: null })
    .where(
      and(
        eq(intents.id, id),
        eq(intents.version, version),
        isNull(intents.completed_at),
        gt(intents.lease_until, sql`clock_timestamp()`),
      ),
    )
    .returning({ id: intents.id });
  return Boolean(completed);
}

// Trusted dispatchers stage before external work. An HTTP receipt can never
// select its own origin, create a generation or replace an existing binding.
export async function stagePublication(
  tx: Tx,
  input: Generation,
  assets: readonly Asset[],
  result: { totalDuration: number; renditions: string[] },
  ownerToken?: string,
): Promise<Receipt> {
  const { video_id: videoId, attempt } = input;
  const generationId = await stageGeneration(tx, input, assets);
  const receipt: Receipt = {
    receiptVersion: 1,
    videoId,
    attempt,
    generationId,
    masterKey: `videos/${videoId}/${generationId}/master.m3u8`,
    status: 'completed',
    totalDuration: result.totalDuration,
    renditions: result.renditions,
    transcodedSize: Number(assets.reduce((sum, obj) => sum + obj.size, 0n)),
    inventorySha256: inventoryDigest(assets),
  };
  if (!Number.isSafeInteger(receipt.transcodedSize))
    throw new Error('Invalid HLS byte count');
  await tx
    .update(generations)
    .set({ receipt_digest: receiptDigest(receipt) })
    .where(eq(generations.id, generationId));
  const [bound] = await tx
    .update(videos)
    .set({
      expected_generation_id: generationId,
      legacy_callback_attempt: null,
    })
    .where(
      and(
        ownerToken === undefined
          ? callbackGuard(videoId, attempt)
          : workerGuard(videoId, attempt, ownerToken),
        isNull(videos.expected_generation_id),
        noDeletion(videoId),
      ),
    )
    .returning({ id: videos.id });
  if (!bound) throw new TranscodeFailure('ownership_lost');
  return receipt;
}

function noDeletion(videoId: string) {
  return sql`NOT EXISTS (SELECT 1 FROM ${intents} WHERE ${intents.video_id} = ${videoId} AND ${intents.completed_at} IS NULL)`;
}

export function callbackIdentity(
  videoId: string,
  attempt: number,
  receipt?: Receipt,
) {
  if (!receipt)
    return and(
      eq(videos.legacy_callback_attempt, attempt),
      isNull(videos.expected_generation_id),
      noDeletion(videoId),
    );
  return and(
    eq(videos.expected_generation_id, receipt.generationId),
    sql`EXISTS (SELECT 1 FROM ${generations} WHERE ${matchingGeneration(receipt, 'staged')})`,
    noDeletion(videoId),
  );
}

function matchingGeneration(receipt: Receipt, state: 'staged' | 'published') {
  return and(
    eq(generations.id, receipt.generationId),
    eq(generations.video_id, receipt.videoId),
    eq(generations.attempt, receipt.attempt),
    eq(generations.state, state),
    eq(generations.receipt_digest, receiptDigest(receipt)),
  );
}

export async function loadPublication(
  db: DrizzleDb,
  receipt: Receipt,
  state: 'staged' | 'published',
) {
  const [generation] = await db
    .select({ backend: generations.backend, bucket: generations.bucket })
    .from(generations)
    .where(matchingGeneration(receipt, state))
    .limit(1);
  if (!generation) return;
  const assets = await db
    .select()
    .from(objects)
    .where(eq(objects.generation_id, receipt.generationId));
  if (inventoryDigest(assets) !== receipt.inventorySha256) return;
  return { origin: generation, assets };
}

// All origin I/O precedes the short promotion transaction. Lock in video,
// generation, inventory order. A stale final lease rolls the entire write back.
export async function publishGeneration(
  tx: Tx,
  receipt: Receipt,
  origin: ArtifactOrigin,
  ownerToken?: string,
) {
  const { videoId, attempt, generationId } = receipt;
  const guard = and(
    ownerToken === undefined
      ? callbackGuard(videoId, attempt)
      : workerGuard(videoId, attempt, ownerToken),
    eq(videos.expected_generation_id, generationId),
    noDeletion(videoId),
  );
  const [eligible] = await tx
    .select({ id: videos.id })
    .from(videos)
    .where(guard)
    .for('update');
  if (!eligible) return false;
  const [generation] = await tx
    .update(generations)
    .set({ state: 'published' })
    .where(
      and(
        matchingGeneration(receipt, 'staged'),
        eq(generations.backend, origin.backend),
        eq(generations.bucket, origin.bucket),
      ),
    )
    .returning({ id: generations.id });
  if (!generation) return false;
  const assets = await tx
    .select()
    .from(objects)
    .where(eq(objects.generation_id, generationId))
    .for('share');
  if (inventoryDigest(assets) !== receipt.inventorySha256)
    throw new TranscodeFailure('publication');
  const [ready] = await tx
    .update(videos)
    .set({
      ...terminalFields('ready'),
      master_m3u8_key: receipt.masterKey,
      transcoded_size: BigInt(receipt.transcodedSize),
      duration: receipt.totalDuration,
      resolutions: receipt.renditions,
    })
    .where(guard)
    .returning({ id: videos.id });
  if (!ready) throw new TranscodeFailure('ownership_lost');
  return true;
}
