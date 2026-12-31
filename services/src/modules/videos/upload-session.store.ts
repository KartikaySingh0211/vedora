import { and, eq, gt, isNull, lte, or, sql } from 'drizzle-orm';
import type { DrizzleDb } from '../../database/database.module';
import {
  playlist_memberships as memberships,
  upload_sessions as sessions,
  videos,
} from '../../database/schema';

type Tx = Parameters<Parameters<DrizzleDb['transaction']>[0]>[0];
type Reservation = Pick<
  typeof sessions.$inferSelect,
  | 'video_id'
  | 'user_id'
  | 'key_digest'
  | 'fingerprint'
  | 'backend'
  | 'bucket'
  | 'object_key'
  | 'expected_size'
>;

// A candidate video and its reservation must share a transaction. On a duplicate
// or conflict the caller must roll back any new candidate and read the winner
// by owner and key. A storage-key collision alone is never proof of a retry.
export async function reserveUpload(
  tx: Tx,
  input: Reservation,
): Promise<'created' | 'duplicate' | 'conflict'> {
  const {
    video_id,
    user_id,
    key_digest,
    fingerprint,
    backend,
    bucket,
    object_key,
    expected_size,
  } = input;
  const [candidate] = await tx
    .select({ id: videos.id })
    .from(videos)
    .where(
      and(
        eq(videos.id, video_id),
        eq(videos.user_id, user_id),
        eq(videos.status, 'uploading'),
        eq(videos.size, expected_size),
      ),
    )
    .for('update');
  if (!candidate) return 'conflict';

  const [created] = await tx
    .insert(sessions)
    .values({
      video_id,
      user_id,
      key_digest,
      fingerprint,
      backend,
      bucket,
      object_key,
      expected_size,
    })
    .onConflictDoNothing()
    .returning({ id: sessions.video_id });
  if (created) return 'created';
  if (!key_digest) return 'conflict';

  const [existing] = await tx
    .select({ fingerprint: sessions.fingerprint, size: sessions.expected_size })
    .from(sessions)
    .where(
      and(eq(sessions.user_id, user_id), eq(sessions.key_digest, key_digest)),
    );
  return existing?.fingerprint === fingerprint &&
    existing.size === expected_size
    ? 'duplicate'
    : 'conflict';
}

// Lock before sampling the database clock so a wait cannot consume a new lease
// or allow a stale completion to pass its expiry check.
async function lockSession(tx: Tx, videoId: string): Promise<boolean> {
  const [locked] = await tx
    .select({ id: sessions.video_id })
    .from(sessions)
    .where(eq(sessions.video_id, videoId))
    .for('update');
  return Boolean(locked);
}

// A version is a fencing token. Reclaim only an idle or expired, open session.
// No provider calls belong inside these transactions.
export async function claimUpload(
  tx: Tx,
  videoId: string,
  version: number,
): Promise<number | null> {
  if (!(await lockSession(tx, videoId))) return null;
  const [claim] = await tx
    .update(sessions)
    .set({
      version: sql`${sessions.version} + 1`,
      lease_until: sql`clock_timestamp() + interval '60 seconds'`,
    })
    .where(
      and(
        eq(sessions.video_id, videoId),
        eq(sessions.version, version),
        isNull(sessions.closed_at),
        or(
          isNull(sessions.lease_until),
          lte(sessions.lease_until, sql`clock_timestamp()`),
        ),
      ),
    )
    .returning({ version: sessions.version });
  return claim?.version ?? null;
}

export async function closeUpload(
  tx: Tx,
  videoId: string,
  version: number,
): Promise<boolean> {
  if (!(await lockSession(tx, videoId))) return false;
  const [closed] = await tx
    .update(sessions)
    .set({ closed_at: sql`clock_timestamp()`, lease_until: null })
    .where(
      and(
        eq(sessions.video_id, videoId),
        eq(sessions.version, version),
        isNull(sessions.closed_at),
        gt(sessions.lease_until, sql`clock_timestamp()`),
      ),
    )
    .returning({ id: sessions.video_id });
  return Boolean(closed);
}

// Only the inserting caller may increment the total in this transaction.
export async function recordMembership(
  tx: Tx,
  videoId: string,
  playlistId: string,
): Promise<boolean> {
  const [video] = await tx
    .select({ id: videos.id })
    .from(videos)
    .where(and(eq(videos.id, videoId), eq(videos.playlist_id, playlistId)))
    .for('update');
  if (!video) return false;
  const [created] = await tx
    .insert(memberships)
    .values({ video_id: videoId, playlist_id: playlistId })
    .onConflictDoNothing()
    .returning({ id: memberships.video_id });
  return Boolean(created);
}
