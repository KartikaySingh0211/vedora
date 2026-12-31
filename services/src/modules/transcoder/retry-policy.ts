import {
  StorageTransferError,
  type StorageFailureReason,
} from '../../infra/storage/storage.service';
import { CYCLE_LIMIT, MAX_ATTEMPT, recoveryAttempt } from './job-lifecycle';

export type FailureReason =
  | StorageFailureReason
  | 'invalid_media'
  | 'unsupported'
  | 'callback'
  | 'lease_expired'
  | 'ownership_lost'
  | 'database'
  | 'publication';

const summaries: Record<FailureReason, string> = {
  timeout: 'Storage request timed out',
  reset: 'Storage connection reset',
  throttled: 'Storage provider throttled the request',
  provider_unavailable: 'Storage provider unavailable',
  source_missing: 'Video source file not found',
  configuration: 'Transcoder configuration failure',
  invalid_media: 'Invalid media',
  unsupported: 'Unsupported media',
  callback: 'external failure',
  lease_expired: 'Execution lease expired',
  ownership_lost: 'Execution ownership lost',
  database: 'Database transition unconfirmed',
  publication: 'Dispatch unconfirmed',
  unknown: 'Unknown execution failure [redacted]',
};

export class TranscodeFailure extends Error {
  constructor(
    readonly reason: FailureReason,
    message = summaries[reason],
  ) {
    super(message);
  }
}

export function classifyFailure(error: unknown): FailureReason {
  if (
    error instanceof TranscodeFailure ||
    error instanceof StorageTransferError
  ) {
    if (Object.hasOwn(summaries, error.reason)) return error.reason;
  }
  return 'unknown';
}

export function failureSummary(error: unknown): string {
  return summaries[classifyFailure(error)];
}

type Position = { attempt: number; cycle_attempt: number };
type Decision =
  | { action: 'preserve' | 'terminal'; reason: FailureReason }
  | ({ action: 'retry'; delayMs: number; reason: FailureReason } & Position);

// Pure preview only. Never advance a counter or sample a deadline in the
// running worker until guarded scheduling is enabled in a later phase.
export function decideRetry(
  reason: FailureReason,
  row: Position,
  random: () => number,
): Decision {
  switch (reason) {
    case 'ownership_lost':
    case 'database':
    case 'publication':
      return { action: 'preserve', reason };
    case 'timeout':
    case 'reset':
    case 'throttled':
    case 'provider_unavailable':
    case 'lease_expired':
      break;
    default:
      return { action: 'terminal', reason };
  }

  if (
    !Number.isInteger(row.cycle_attempt) ||
    row.cycle_attempt < 1 ||
    row.cycle_attempt >= CYCLE_LIMIT ||
    row.attempt < row.cycle_attempt ||
    row.attempt >= MAX_ATTEMPT
  )
    return { action: 'terminal', reason };
  const next = recoveryAttempt(row);
  if (!next) return { action: 'terminal', reason };
  const sample = random();
  if (!Number.isFinite(sample) || sample < 0 || sample > 1)
    throw new RangeError('Retry jitter must be between zero and one');
  const cap = Math.min(300_000, 30_000 * 2 ** (row.cycle_attempt - 1));
  const delayMs = Math.round((cap / 2) * (1 + sample));
  return { action: 'retry', reason, ...next, delayMs };
}
