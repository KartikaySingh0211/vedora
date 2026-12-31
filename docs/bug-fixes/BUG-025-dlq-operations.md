# BUG-025 - Malformed deliveries, safe review and history retention

2026-12-30 · Backend / transcoder and Redis · High · Resolved and [integrated in Phase D](../v2/PROGRESS.md#goal-12-phase-d).

## 1. Symptoms and sanitized evidence

[Goal 1.2](../v2/plans/goal-1.2.md) recorded R04, R05 and R07 as design findings. No production incident was observed. Malformed processing copies could disappear without evidence. Unexpected identifiers and raw driver errors could reach logs. A05 traced the removal failure to the shared Redis adapter. A04 injected a synthetic marker at the underlying client and reproduced the leak through the real adapter. The test fixture also triggered a database constraint before exercising cleanup.

```text
12D-Q3  Redis LREM failed: [synthetic marker redacted]
12D-T1  error: new row for relation "videos" violates check constraint "videos_job_cycle_check"
```

## 2. Root causes and corrections

Paths start at `services/src`. [ADR-020](../decisions/ADR-020-dlq-operations.md) records the decision and rollback.

| Finding | Cause and effect | Correction |
| --- | --- | --- |
| R04 | Mutable video state alone loses prior failure context. Automatic replay could bypass the owner or consume duplicate attempts. | Reuse the [existing owner transaction](../decisions/ADR-019-retry-scheduling.md) in `modules/videos/video.service.ts`. Test one winner, fresh metadata, preserved earlier history and no automatic replay. Review through [read-only keyset queries](../v2/transcode-dlq-runbook.md). |
| R05 | The poller and recovery path removed malformed entries independently. A lost acknowledgment could repeat an observation. | In `modules/transcoder/transcoder.service.ts`, commit digest-only evidence through `retry-store.ts` before removal when retry handling is enabled. A duplicate uses the existing row. A failed commit preserves the processing copy. |
| R05 / R07 · 12D-Q1 | Structural parsing allowed arbitrary strings in video IDs before lock and path construction. | Validate the canonical UUID shape in both enabled paths before use. Preserve valid obsolete deliveries and legacy recovery rules. Empty deliveries receive a digest. |
| R07 · 12D-Q2 | Polling and recovery warnings interpolated exception messages. | Use fixed warnings in `modules/transcoder/transcoder.processor.ts`. |
| R07 · 12D-Q3 | A mocked removal bypassed the adapter that logged driver text. That text can include command arguments. | A01 assigned A02 the narrow `infra/redis/redis.service.ts` LREM catch. Use a constant warning and preserve the zero result. Assert no marker, retained evidence and successful later removal. |
| R04 / R05 · 12D-T1 | A fixture inserted attempt 103 with an inconsistent cycle counter. | A04 paired the counters in the integration seed. No production constraint changed. |

## 3. Retention safeguards

The processor and service gate the [bounded purge](../v2/transcode-dlq-runbook.md#retention-and-rollback) on both explicit switches. In a single statement, `retry-store.ts` skips locked rows, excludes unresolved attempts and deletes at most 100 eligible records per table. Video deletion still cascades history. Disable purge first during rollback and reconcile by video and attempt before reverting.

## 4. Verification and testing

A04 ran [U and I](../v2/plans/goal-1.2.md#verification-commands-and-evidence) after correction. All 128 focused tests and 51 integration cases passed without skips, including 32 Redis cases. `modules/videos/video.service.spec.ts` covers publication ordering and losing reservations. `services/test/job-lifecycle.e2e-spec.ts` covers concurrent owner replay, foreign access, malformed inputs, failed writes, zero and rejected removals, redaction, paused cleanup, cutoffs and bounded batches. A05 passed re-review.

A01 ran all five runbook queries in a read-only repeatable-read snapshot on PostgreSQL 16.16. The 105 open rows had identical timestamps. Pages returned 50, 50, 5 and 0 entries with 105 unique identities. Oldest age and grouped counts matched the fixture. No synthetic storage marker appeared. See [engineering evidence](../ENGINEERING_LOG.md#goal-12-phase-d). Activation and broader lifecycle verification remain pending.
