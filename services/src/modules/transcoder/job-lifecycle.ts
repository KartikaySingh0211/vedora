import type { TranscodeJobData } from './dto/transcode-job.dto';
import { and, eq, gt, isNull, lte, or, sql } from 'drizzle-orm';
import { videos } from '../../database/schema';

// Identity lives in a PostgreSQL integer. Never wrap a stale callback's fence.
export const MAX_ATTEMPT = 2_147_483_647;
export const CYCLE_LIMIT = 3;

export function retryEnabled(): boolean {
  return process.env.TRANSCODE_RETRY_ENABLED === 'true';
}

// A paused scheduler must leave persisted deadlines intact. A scheduled scan
// cannot reclaim an ordinary pending row after a failed publication either.
export function deadlineGuard(scheduledOnly: boolean) {
  const due = retryEnabled()
    ? lte(videos.retry_at, sql`statement_timestamp()`)
    : undefined;
  return scheduledOnly
    ? (due ?? sql`false`)
    : or(isNull(videos.retry_at), due);
}

export function nextAttempt(attempt: number): number | null {
  return Number.isInteger(attempt) && attempt > 0 && attempt < MAX_ATTEMPT
    ? attempt + 1
    : null;
}

export function recoveryAttempt(row: {
  attempt: number;
  cycle_attempt: number;
}) {
  const attempt = nextAttempt(row.attempt);
  if (attempt === null || row.cycle_attempt >= CYCLE_LIMIT) return null;
  return { attempt, cycle_attempt: row.cycle_attempt + 1 };
}

export function dispatchId(videoId: string, attempt: number): string {
  return `vdr_job_${videoId}_${attempt}`;
}

function lockedTime(videoId: string) {
  // UPDATE can evaluate WHERE before waiting on a row lock. Read the clock
  // after acquiring that lock, so a blocked heartbeat cannot revive a lease.
  return sql`(
    SELECT clock_timestamp()
    FROM (SELECT id FROM ${videos} WHERE id = ${videoId} FOR UPDATE) AS locked
  )`;
}

export function leaseExpiry(videoId: string) {
  return sql`${lockedTime(videoId)} + interval '60 seconds'`;
}

export function claimGuard(videoId: string, attempt: number) {
  return and(
    eq(videos.id, videoId),
    eq(videos.attempt, attempt),
    eq(videos.status, 'uploaded'),
    eq(videos.enqueue_state, 'enqueued'),
    eq(videos.active_job_id, dispatchId(videoId, attempt)),
    isNull(videos.heartbeat_lease),
  );
}

function processing(videoId: string, attempt: number) {
  return and(
    eq(videos.id, videoId),
    eq(videos.attempt, attempt),
    eq(videos.status, 'processing'),
    eq(videos.enqueue_state, 'processing'),
  );
}

export function workerGuard(videoId: string, attempt: number, token: string) {
  return and(
    processing(videoId, attempt),
    eq(videos.active_job_id, token),
    gt(videos.heartbeat_lease, lockedTime(videoId)),
  );
}

export function callbackGuard(videoId: string, attempt: number) {
  return and(
    processing(videoId, attempt),
    or(
      and(isNull(videos.active_job_id), isNull(videos.heartbeat_lease)),
      lte(videos.heartbeat_lease, sql`clock_timestamp()`),
    ),
  );
}

export type RecoverySnapshot = {
  active_job_id: string | null;
  cycle_attempt: number;
};

export function recoveryGuard(
  videoId: string,
  attempt: number,
  observed: RecoverySnapshot,
) {
  return and(
    processing(videoId, attempt),
    lte(videos.heartbeat_lease, sql`clock_timestamp()`),
    eq(videos.cycle_attempt, observed.cycle_attempt),
    observed.active_job_id === null
      ? isNull(videos.active_job_id)
      : eq(videos.active_job_id, observed.active_job_id),
  );
}

export function terminalFields(
  status: 'ready' | 'failed',
  error: string | null = null,
) {
  return {
    status,
    enqueue_state: 'pending' as const,
    active_job_id: null,
    heartbeat_lease: null,
    enqueued_at: null,
    last_error: error,
    updated_at: sql`clock_timestamp()`,
  };
}

// Legacy attempts-only deliveries may identify expired work, but cannot
// prove publication or grant a claim without the stable dispatch ID.
export function parseDelivery(raw: string, allowLegacyHint = false) {
  try {
    const job = JSON.parse(raw) as TranscodeJobData;
    const attempt = job.attempt ?? job.attempts;
    if (
      !attempt ||
      !Number.isInteger(attempt) ||
      attempt < 1 ||
      attempt > MAX_ATTEMPT ||
      typeof job.videoId !== 'string' ||
      !job.videoId.trim() ||
      typeof job.storageKey !== 'string' ||
      !job.storageKey.trim() ||
      !Array.isArray(job.resolutions) ||
      !job.resolutions.every((value) => typeof value === 'string') ||
      (job.attempts !== undefined && job.attempts !== attempt)
    )
      return null;
    const hint =
      allowLegacyHint && job.attempt === undefined && job.jobId === undefined;
    if (!hint && job.jobId !== dispatchId(job.videoId, attempt)) return null;
    return { ...job, attempt };
  } catch {
    return null;
  }
}

export function replayGuard(
  row: typeof videos.$inferSelect & { revision: string },
) {
  return and(
    eq(videos.id, row.id),
    eq(videos.status, row.status),
    eq(videos.enqueue_state, 'enqueued'),
    eq(videos.active_job_id, dispatchId(row.id, row.attempt)),
    eq(videos.attempt, row.attempt),
    eq(videos.cycle_attempt, row.cycle_attempt),
    or(
      isNull(videos.heartbeat_lease),
      lte(videos.heartbeat_lease, sql`clock_timestamp()`),
    ),
    sql`xmin::text = ${row.revision}`,
  );
}
