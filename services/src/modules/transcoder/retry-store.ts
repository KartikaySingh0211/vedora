import { createHash } from 'node:crypto';
import { and, eq, isNull, sql, type SQL } from 'drizzle-orm';
import type { DrizzleDb } from '../../database/database.module';
import {
  transcode_dead_letters as letters,
  transcode_quarantine as quarantine,
  videos,
} from '../../database/schema';
import { nextAttempt, retryEnabled, terminalFields } from './job-lifecycle';
import {
  decideRetry,
  failureSummary,
  TranscodeFailure,
  type FailureReason,
} from './retry-policy';

// Call only inside the transaction that owns the guarded lifecycle write.
// There is no separate connection, queue acknowledgment or scheduler here.
type RetryTransaction = Parameters<Parameters<DrizzleDb['transaction']>[0]>[0];
type TerminalEvidence = Pick<
  typeof letters.$inferInsert,
  'video_id' | 'attempt' | 'cycle_attempt' | 'origin' | 'reason'
>;

// The lock serializes the decision with heartbeats, callbacks and recovery.
// Recheck the full guard on UPDATE, including lease validity at write time.
export async function commitFailure(
  db: DrizzleDb,
  guard: SQL | undefined,
  origin: TerminalEvidence['origin'],
  reason: FailureReason,
): Promise<boolean> {
  if (
    !guard ||
    reason === 'ownership_lost' ||
    reason === 'database' ||
    reason === 'publication'
  )
    return false;

  return db.transaction(async (tx) => {
    const [row] = await tx
      .select({
        storage_key: videos.storage_key,
        video_id: videos.id,
        attempt: videos.attempt,
        cycle_attempt: videos.cycle_attempt,
      })
      .from(videos)
      .where(guard)
      .for('update');
    if (!row) return false;

    // A lease can expire before a worker discovers that there is no source
    // mapping. Never leave an impossible-to-publish deadline in that case.
    // Match parseDelivery's JS whitespace rules, without retaining the key
    // in the execution position or dead-letter evidence.
    const { storage_key, ...position } = row;
    const cause =
      !storage_key?.trim() && origin !== 'callback' ? 'source_missing' : reason;
    const decision = decideRetry(cause, position, Math.random);
    if (decision.action === 'preserve') return false;
    const summary = failureSummary(new TranscodeFailure(cause));
    const [changed] = await tx
      .update(videos)
      .set(
        decision.action === 'retry'
          ? {
              status: 'uploaded',
              enqueue_state: 'pending',
              active_job_id: null,
              heartbeat_lease: null,
              enqueued_at: null,
              attempt: decision.attempt,
              cycle_attempt: decision.cycle_attempt,
              retry_at: sql`clock_timestamp() + ${decision.delayMs} * interval '1 millisecond'`,
              updated_at: sql`clock_timestamp()`,
              last_error: summary,
            }
          : terminalFields('failed', summary),
      )
      .where(guard)
      .returning({ id: videos.id });
    if (!changed) return false;
    if (decision.action === 'terminal')
      await recordDeadLetter(tx, { ...position, origin, reason: cause });
    return true;
  });
}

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

export function retentionEnabled(): boolean {
  return retryEnabled() && process.env.TRANSCODE_DLQ_PURGE_ENABLED === 'true';
}

// One statement, one cutoff clock and one bounded batch per table. Lock the
// selected keys so concurrent workers skip them. Elapsed hours avoid DST shifts.
export async function purgeExpiredEvidence(db: DrizzleDb) {
  if (!retentionEnabled()) return { resolved: 0, quarantine: 0 };
  const { rows } = await db.execute<{ resolved: number; quarantine: number }>(sql`
    WITH expired_letters AS (
      SELECT video_id, attempt FROM ${letters}
      WHERE resolved_at IS NOT NULL
        AND resolved_at < statement_timestamp() - interval '720 hours'
      ORDER BY resolved_at, video_id, attempt
      LIMIT 100 FOR UPDATE SKIP LOCKED
    ), removed_letters AS (
      DELETE FROM ${letters} AS d USING expired_letters AS e
      WHERE d.video_id = e.video_id AND d.attempt = e.attempt
        AND d.resolved_at IS NOT NULL
      RETURNING 1
    ), expired_quarantine AS (
      SELECT digest, source, reason FROM ${quarantine}
      WHERE created_at < statement_timestamp() - interval '168 hours'
      ORDER BY created_at, digest, source, reason
      LIMIT 100 FOR UPDATE SKIP LOCKED
    ), removed_quarantine AS (
      DELETE FROM ${quarantine} AS q USING expired_quarantine AS e
      WHERE q.digest = e.digest AND q.source = e.source AND q.reason = e.reason
      RETURNING 1
    )
    SELECT (SELECT count(*)::int FROM removed_letters) AS resolved,
           (SELECT count(*)::int FROM removed_quarantine) AS quarantine
  `);
  return rows[0];
}
