# ADR-018 - PostgreSQL retry storage

2026-12-30 · Approved for [Goal 1.2 Phase B](../v2/plans/goal-1.2.md). [BUG-023](../bug-fixes/BUG-023-retry-storage.md) covers the migration correction and tests.

## Decision

Keep deadlines beside the authoritative video and terminal evidence in separate tables. Redis delivery can be repeated or lost and a new attempt clears the video's last error. Neither provides a durable history. PostgreSQL lets a future caller commit a guarded transition and its evidence together. This costs extra indexes and requires migration coordination. At Phase B the [failure policy](ADR-017-transcode-failure-policy.md) remained a preview. [ADR-019](ADR-019-retry-scheduling.md) records guarded integration in Phase C.

- **R02**. A non-null `videos.retry_at` must be finite. Only uploaded, pending videos at cycle attempt two or later may carry it. Active job, heartbeat lease and enqueue time must all be null. A partial index orders deadlines by time and video ID. Existing videos retain null deadlines. No scheduler consumes the index yet.
- **R04**. One terminal row per video and execution attempt records cycle position (1–3, at most the attempt), origin (worker, callback or sweeper) and an allowlisted reason. Video deletion cascades. `recordDeadLetter` lets duplicate errors abort the caller's transaction. `resolveDeadLetter` updates an open row once using the database clock and exactly the next identity. Resolution cannot predate creation. Missing history, prior resolution or identity overflow returns false. Open and resolved rows have separate lookup and retention indexes.
- **R05 and R07**. `recordQuarantine` stores a lowercase SHA-256 digest of the input, queue or processing source, the fixed malformed reason and database time. Repeated keys return false without refreshing retention age. A digest can correlate repeated inputs. Restrict access and never use it to authorize a transition. Quarantine has its own age index and no inferred video association.

[Storage helpers](../../services/src/modules/transcoder/retry-store.ts) require a caller transaction. A future caller must check lifecycle ownership, handle failed resolution and commit before queue acknowledgment. SQL constraints alone cannot establish ownership. Phase C owns runtime scheduling and terminal writes. Phase D owns replay, malformed-entry handling and purge. No new public fields, live evidence writes, retention task or backfill ship here.

## Rollout

1. Before any separately approved deployment, confirm migration history through 0007 and rehearse [0008](../../services/drizzle/0008_transcode_retry.sql) on a representative disposable copy. Check row counts, available index space and long-running transactions. Local fixtures do not establish production lock duration.
2. Schedule a low-traffic window. ALTER TABLE can take an exclusive lock and validating the check scans videos. Ordinary index creation can block writes. Use bounded lock waits and monitor blocked sessions. On contention stop the rollout, inspect migration history and schema, then reschedule after blockers clear.
3. Apply 0008 **before deploying the new application**. Full Drizzle video reads select `retry_at` even with scheduling inactive. Verify the new column, checks, tables and indexes, unchanged existing rows and a full video read before advancing.
4. For Phase B rollback restore the previous application and leave additive structures intact. Preserve any evidence. If non-null deadlines or active writers exist, pause and reconcile before reverting because older code cannot honor deferred work. No production migration was performed.
