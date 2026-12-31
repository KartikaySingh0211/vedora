# ADR-020 - Dead-letter review, quarantine and retention

2026-12-30 · [Goal 1.2 D](../v2/plans/goal-1.2.md) · [Accepted and integrated](../v2/PROGRESS.md#goal-12-phase-d). Activation remains disabled. See [BUG-025](../bug-fixes/BUG-025-dlq-operations.md) and the [operator runbook](../v2/transcode-dlq-runbook.md).

## Context

Only a valid processing attempt can identify a failed execution. A malformed message can contain credentials, point at a real video or lack any identity. Discarding it hides producer faults. Copying the body into a second queue creates an unsafe replay path and extends exposure. A new public administration route would require additional access controls.

## Decision

- Keep the [Phase C owner transaction](ADR-019-retry-scheduling.md). A read-only operator can count and page open attempts using the [Phase B index](ADR-018-retry-storage.md). The current owner alone initiates an individual retry using current source metadata. Concurrent reservations have one winner. Resolution commits before publication. No unattended drain or payload replay.
- With `TRANSCODE_RETRY_ENABLED=true`, validate the video UUID before using a parsed message for a lock, path or log. Retain legacy attempt hints for reconciliation only. Treat malformed entries, including empty strings, separately from valid obsolete entries and transport failures.
- Both consumers see the processing list after the atomic move. Commit a SHA-256 digest of the received string, source `processing`, reason `malformed` and database time before removing one copy. Both consumers use the same conflict key. A failed commit leaves Redis untouched. An ambiguous removal permits repeated observations without resetting the evidence clock. This is an at-least-once handoff across two stores.
- Gate cleanup separately on `TRANSCODE_DLQ_PURGE_ENABLED=true` and the retry switch. Worker and monolith instances run every minute, prevent local overlap and skip locked candidates. A single PostgreSQL statement selects and removes up to 100 entries per table using indexed order and one statement clock. Only resolutions strictly older than 720 hours and quarantines strictly older than 168 hours qualify. Elapsed hours avoid daylight-saving shifts. Open history remains until resolution or video deletion.

## Consequences and rollback

Counts represent distinct retained evidence, not occurrence frequency. A repeated observation after expiry can create new evidence. Workers can each process a batch, so the limit applies per invocation. A backlog delays deletion. Quarantine cannot reconstruct or attribute a job. Failure messages omit driver details at the acknowledgment and processor boundaries.

Leave both switches unset pending Phase E and separate activation approval. Stop purge first during rollback. Drain consumers and reconcile open attempts and deadlines before switching writers. Disabling quarantine restores prior discard behavior. Changing flags cannot restore expired evidence. No schema or public contract changes.
