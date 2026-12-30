import { createHash } from 'node:crypto';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { DrizzleDb } from '../../database/database.module';
import {
  transcode_dead_letters as letters,
  transcode_quarantine as quarantine,
} from '../../database/schema';
import { nextAttempt } from './job-lifecycle';

// Call only inside the transaction that owns the guarded lifecycle write.
// There is no separate connection, queue acknowledgment or scheduler here.
type RetryTransaction = Parameters<Parameters<DrizzleDb['transaction']>[0]>[0];
type TerminalEvidence = Pick<
  typeof letters.$inferInsert,
  'video_id' | 'attempt' | 'cycle_attempt' | 'origin' | 'reason'
>;

export async function recordDeadLetter(
  tx: RetryTransaction,
  evidence: TerminalEvidence,
): Promise<void> {
  // A duplicate must abort the transaction. Never overwrite an old disposition.
  const { video_id, attempt, cycle_attempt, origin, reason } = evidence;
  await tx
    .insert(letters)
    .values({ video_id, attempt, cycle_attempt, origin, reason });
}

export async function resolveDeadLetter(
  tx: RetryTransaction,
  videoId: string,
  attempt: number,
): Promise<boolean> {
  const replacement = nextAttempt(attempt);
  if (replacement === null) return false;
  const [resolved] = await tx
    .update(letters)
    .set({
      resolved_at: sql`clock_timestamp()`,
      replacement_attempt: replacement,
    })
    .where(
      and(
        eq(letters.video_id, videoId),
        eq(letters.attempt, attempt),
        isNull(letters.resolved_at),
      ),
    )
    .returning({ id: letters.video_id });
  // Pre-migration failures intentionally have no evidence row.
  return Boolean(resolved);
}

export async function recordQuarantine(
  tx: RetryTransaction,
  source: (typeof quarantine.$inferInsert)['source'],
  raw: string,
): Promise<boolean> {
  // A retried acknowledgment must not reset the original retention clock.
  const digest = createHash('sha256').update(raw).digest('hex');
  const [created] = await tx
    .insert(quarantine)
    .values({ digest, source, reason: 'malformed' })
    .onConflictDoNothing()
    .returning({ digest: quarantine.digest });
  return Boolean(created);
}
