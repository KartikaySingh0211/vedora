// Identity lives in a PostgreSQL integer. Never wrap a stale callback's fence.
export const MAX_ATTEMPT = 2_147_483_647;
export const CYCLE_LIMIT = 3;

export function nextAttempt(attempt: number): number | null {
  return Number.isInteger(attempt) && attempt > 0 && attempt < MAX_ATTEMPT
    ? attempt + 1
    : null;
}

export function recoveryAttempt(row: { attempt: number; cycle_attempt: number }) {
  const attempt = nextAttempt(row.attempt);
  if (attempt === null || row.cycle_attempt >= CYCLE_LIMIT) return null;
  return { attempt, cycle_attempt: row.cycle_attempt + 1 };
}

export function dispatchId(videoId: string, attempt: number): string {
  return `vdr_job_${videoId}_${attempt}`;
}
