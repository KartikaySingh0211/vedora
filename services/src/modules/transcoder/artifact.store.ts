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

// Record known object identity before deletion. This is neither authorization
// to delete nor proof that any object is absent.
export async function enqueueCleanup(tx: Tx, input: Intent): Promise<boolean> {
  const { video_id, backend, bucket, object_key, due_at } = input;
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
