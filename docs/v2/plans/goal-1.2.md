# Goal 1.2 - Retry strategies and dead-letter queue

Revision 1, 2026-12-29. **Plan approved. All five phases integrated. Goal complete.** Baseline [develop/v2 at 1b569bf](https://github.com/KartikaySingh0211/vedora/commit/1b569bf798337edcaa6b0e35d9054d8ca07992ea).

## Objective and boundaries

Recover transient transcode failures without immediate retry storms. Give each terminal execution a durable, inspectable disposition. Preserve the five video statuses, stable dispatch IDs, signed callback contract, owner-only retry, Redis lists and PostgreSQL lease rules from [Goal 1.1](goal-1.1.md). This covers transcode jobs only. Artifact atomicity and broader crash recovery belong to 1.3, shutdown redesign to 1.4, dashboards to 2.x and queue replacement or throughput tuning to 3.x/4.x. No new public administration surface, production migration, deployment or exactly-once guarantee.

## Evidence and finding register

The following are code observations and design gaps, not production incidents. Paths below start at services/src unless stated. Phase A addresses classification in R01 and redaction in R07. Phase B adds storage for R02, R04, R05 and R07. Phase C implements scheduling behind a disabled switch. Phase D adds guarded quarantine, retention and read-only review. A02 owns backend corrections, A04 owns verification, A05 reviews each integrated revision and A06 reconciles documentation. Keep IDs through acceptance.

| ID | Baseline evidence and consequence | Proposed correction and proof |
| --- | --- | --- |
| R01 | modules/transcoder/transcoder.service.ts 725-750, 898-909, 1031-1080 sends eligible worker and signed failure reports to failed regardless of cause. infra/storage/storage.service.ts 367-412 logs exceptions and returns false for both absent input and temporary download failure. modules/transcoder/ffmpeg.service.ts 230-301 wraps probe errors. | A and C. Preserve typed causes at boundaries. Test network timeout vs absent input, corrupt media, unknown causes and signed failures. Never infer retryability from error text. |
| R02 | modules/transcoder/job-lifecycle.ts 6-22 caps a cycle at three. The expired lease path in transcoder.service.ts 1174-1205 reserves and pushes immediately. database/schema.ts 88-123 has no due time. Simultaneous expirations can burst. | B and C. Store one randomized deadline per replacement, enforce it at reservation and test clock boundaries and competing schedulers. |
| R03 | transcoder.service.ts 163-291 and 1275 onward admit pending uploads through manual dispatch and sweeps. A timer only in the worker would be bypassed by these paths. A failed push does not prove absence. | C. Guard every pending reservation, preserve same-attempt compensation and replay, prove early manual calls cannot skip the deadline. |
| R04 | database/schema.ts and modules/videos/video.service.ts 421-487 keep a mutable last_error cleared on retry. No durable terminal ledger or replay history. | B through D. Persist a unique terminal record with failure in one transaction. Resolve it in the owner retry transaction. Test rollback, duplicates, concurrent retries and deletion. |
| R05 | transcoder.service.ts 330-350, 1208-1240 removes malformed processing entries without durable evidence. A valid row may still exist. | D. Record a bounded, deduplicated diagnostic before removal. Never infer authority from invalid data. Inject database outage and failed list removal. |
| R06 | infra/redis/redis.service.ts 39-89 stops reconnecting after five retries. Lines 253-337 can resolve failures to zero, null or empty lists. Repeated scans alone cannot restore a stopped client. | C. Keep commands fail-fast and offline buffering disabled. Cap and jitter reconnect delays while enabled, stop on shutdown, test recovery after more than five failures without restart. Test other Redis consumers. |
| R07 | transcoder.service.ts 730-740 logs ownership tokens. Its sanitizer at 1012 covers selected patterns only. Webhook errorMessage is free text. Persisting raw diagnostics in a DLQ would widen exposure. | A and D. Omit tokens and use allowlisted reason codes and bounded safe summaries. Test logs, database records and runbook output with synthetic secret-like inputs. |
| R08 | modules/transcoder/transcoder.processor.ts 28-63 polls every four seconds and sweeps every minute outside API mode. Existing integration suites require explicit endpoints and the original CI omitted them. | C and E. Use indexed bounded due batches, guard local overlap and verify scheduling on real services with explicit zero-skip checks. Retain the separate recovery sweep. |

[Dispatch](../../decisions/ADR-013-transcode-dispatch.md), [attempt identity](../../decisions/ADR-014-job-cycle.md), [ownership](../../decisions/ADR-015-lease-ownership.md) and [recovery](../../decisions/ADR-016-dispatch-recovery.md) remain constraints. [Current HTTP contract](../../api-docs/README.md) distinguishes manual retry from delivery confirmation. Existing [integration tests](../../../services/test/job-lifecycle.e2e-spec.ts) demonstrate attempts 4-6, exhausted cycles and interrupted handoffs. They do not establish delayed scheduling, durable dead letters or reconnect behavior.

## Architectural alternatives

| Option | Consistency and recovery | Cost and fit |
| --- | --- | --- |
| PostgreSQL deadline on videos plus a dead-letter table, Redis for delivery | Failure and replacement or terminal disposition commit together. Restart reads due rows. Existing dispatch compensation covers the post-commit push gap. | Adds migration, index and polling. Reuses existing guards and transport. **Recommended.** |
| Redis sorted set and dead-letter stream | Efficient time ordering, but SQL ownership and Redis records can diverge on interruption. Requires rebuild, retention policy and a reconciliation protocol. | More cross-store failure modes and operational dependencies. |
| New job/outbox tables with dedicated publisher or queue framework | Durable event history and independent consumers, with additional coordination for ownership, replay and callbacks. | Viable if multiple job types need scheduling. Requires migration of producers, workers and queue semantics beyond this goal. |

## Proposed contract

1. **Classify structured evidence.** Retry allowlisted transport timeouts, connection resets, throttling and temporary provider failures with reliable typed codes. Treat confirmed invalid media, unsupported formats and missing sources as permanent. Unknown or configuration failures stop for review. Treat signed failure callbacks as terminal until a versioned trusted reason code exists. A stale token, failed database write, lost lock or inconclusive push is not an execution failure. Keep the guarded 1.1 recovery path. Never sleep inside a worker or database transaction.
2. **Reserve once.** Keep the existing three executions per cycle including the first. An eligible worker failure or expired lease uses its existing guard in one short database transaction. If retryable and budget remains, increment both counters once, clear owner, lease and enqueue timestamp, set uploaded/pending and persist retry_at using PostgreSQL time. For failed cycle position n propose a delay uniformly sampled from half to all of min(300, 30 × 2^(n−1)) seconds. Current windows are 15–30 and 30–60 seconds. Persist the sample once. Example: 4/1 → 5/2 → 6/3 → failed. Never wrap the identity counter. Lease expiry uses the same budget. Shutdown and redelivery preserve both counters.
3. **Dispatch when due.** A nullable timestamptz retry_at is valid only for scheduled uploaded/pending rows. Existing rows default to null. Null retains normal 1.1 admission and stranded-upload thresholds. A worker or monolith checks up to 50 due rows ordered by deadline and ID every four seconds. Recheck deadline ≤ database time, attempt, state and owner eligibility in the atomic reservation, then clear the deadline. Use the same guard for manual dispatch and ordinary sweeps. Before due, manual dispatch returns the existing ineligible 409. Owner retry of an active scheduled job remains 400. Publish only after commit. Zero or ambiguous publication keeps a recoverable reservation or restores ordinary pending for that same attempt. Never charge a second execution for transport retries. Confirmed redelivery may duplicate Redis entries. Only one worker can claim.
4. **Terminate atomically.** Permanent, unknown, budget-exhausted and identity-exhausted executions enter failed with 1.1 cleanup and one transcode_dead_letters record unique on video ID and terminal attempt. Store cycle position, origin, reason code, database time, resolution time and replacement attempt. Derive access through the current video owner. No raw payload, storage key, credentials or stack trace. Only insert after a guarded winning transition. An insert failure rolls back the transition. Acknowledge the processing entry only after commit. A signed callback losing the race cannot create another record. Existing failed rows remain manually retryable without invented history.
5. **Review and replay.** Use a read-only operator runbook with keyset pagination, oldest open age and counts by reason. No automatic DLQ drain. Existing owner POST /api/v1/videos/:id/retry atomically resolves the matching open record and reserves a new cycle, then publishes outside the transaction. Preserve 200/400/404 semantics and never replay stored payloads. No identity means no retry. Propose cascade on video deletion, retain unresolved records while the video exists, purge resolved records after 30 days in bounded batches. Quarantine malformed deliveries separately by digest, source list and reason for seven days, without replay or attribution. Persist before removal and deduplicate repeated acknowledgments. A missing ledger write keeps the processing copy. Valid obsolete entries and infrastructure errors follow 1.1.

## Proposed execution and gates

All phases require separate owner approval and prior phase acceptance. A01 records exact branch tips, worktrees and ownership at authorization, integrates and checks scope. Proposed goal branch feat/v2-1.2-retry-dlq from verified develop/v2. Each phase starts from the latest accepted goal tip in its own worktree. Serialize shared files. The following paths are relative to services/src unless prefixed with / for repository root. T means modules/transcoder. A04 alone owns test files and generated /docs/openapi.json. A06 owns /docs/ENGINEERING_LOG.md, /docs/v2/PROGRESS.md, this plan, relevant /docs/api-docs guides, /docs/ARCHITECTURE_AND_SYSTEM_DESIGN.md, a numbered ADR and bug reports at implementation. A05 independently reviews guards, privacy, race evidence and finding traceability. Repeat both verification gates after corrections.

### A - Identify failures safely

Depends on accepted Goal 1.1. A02 owns T/retry-policy.ts, T/transcoder.service.ts, T/ffmpeg.service.ts and infra/storage/storage.service.ts. Add a pure decision function with injected randomness and typed error boundaries. Preserve existing storage callers and keep scheduling inactive. A04 adds T/retry-policy.spec.ts and extends T/transcoder.service.spec.ts. Run U and G below. Prove the classification table, jitter limits, identity overflow, redaction and unchanged callback behavior. Risk is retrying permanent faults. Roll back the adapters with the policy disabled.

**Phase A verification.** [BUG-022](../../bug-fixes/BUG-022-transcode-failure-policy.md) records R01 and R07, the local-only write correction (12A-Q1) and two outdated test expectations (12A-T1). A01 also assigned A04 the necessary fixture changes in T/transcoder-decoupling.spec.ts and /services/test/job-lifecycle.e2e-spec.ts. [ADR-017](../../decisions/ADR-017-transcode-failure-policy.md) distinguishes the pure preview from live behavior. Keep the failed-write and redaction protections during rollback.

### B - Persist scheduling and terminal evidence

Depends on A. A02 owns database/schema.ts, T/retry-store.ts and /services/drizzle/0008_transcode_retry.sql with /services/drizzle/meta/0008_snapshot.json and _journal.json. Verify the next migration slot first. Add deadline check, partial due index, terminal and quarantine uniqueness, deletion and retention indexes. A04 extends /services/test/job-lifecycle.e2e-spec.ts. Run U, I and G. Rehearse empty and populated migration, invalid state rejection, duplicate inserts, deletion, rollback on write failure and unchanged old rows. Risk is lock contention. Rehearse on disposable data and leave additive structures inactive on rollback. No production migration in this approval.

**Phase B verification.** [ADR-018](../../decisions/ADR-018-retry-storage.md) covers the schema and deployment dependency. [BUG-023](../../bug-fixes/BUG-023-retry-storage.md) records 12B-Q1 and the six added database cases. [Progress](../PROGRESS.md#goal-12-phase-b) tracks independent verification. Phase C adds guarded runtime integration for R02 and R04. R05 and R07 still need malformed-entry handling and operational controls.

### C - Integrate guarded scheduling and terminal writes

Depends on B. A02 owns T/retry-store.ts, T/job-lifecycle.ts, T/transcoder.service.ts, T/transcoder.processor.ts, modules/videos/video.service.ts and infra/redis/redis.service.ts. Route worker, sweeper and callback outcomes through one transaction boundary. Include resolution on manual retry before enabling writes. Ship disabled until D and E pass. A04 extends T/job-lifecycle.spec.ts, T/transcoder-decoupling.spec.ts, modules/videos/video.service.spec.ts and the integration file from B. Run U, I and G. Test just before, at and after deadlines, skewed clocks, two schedulers, stale callbacks, heartbeat races, manual bypass, Redis reconnects, zero push, restart and exhausted cycles. Require one winning reservation and no publication before due. Risk is mixed writers. Drain old API and workers first. Pause scheduling and reconcile every pending deadline before rollback. Old readers could dispatch early.

**Phase C verification.** [ADR-019](../../decisions/ADR-019-retry-scheduling.md) covers R01–R04, R06 and the scheduling portion of R08. [BUG-024](../../bug-fixes/BUG-024-retry-scheduling.md) tracks 12C-Q1, an unpublishable replacement, and 12C-Q2, whitespace and owner replay validation. The corrected transaction preserves failed identity and open history on HTTP 400. See [verification and approval status](../PROGRESS.md#goal-12-phase-c). Leave scheduling disabled until D and E pass and rollout is authorized.

### D - Make dead letters operable

Depends on C. A02 owns T/retry-store.ts, T/transcoder.service.ts, T/transcoder.processor.ts and modules/videos/video.service.ts. A06 adds /docs/v2/transcode-dlq-runbook.md and updates /docs/api-docs/README.md. A04 extends modules/videos/video.service.spec.ts and the integration file from B. Run U, I and G. Prove owner isolation, one concurrent replay winner, history retention, no automatic replay, malformed-message deduplication, failed quarantine persistence, retention cutoffs and no sensitive content. Risk is accidental purge. Disable purge first, retain all unresolved entries and reconcile by video and attempt before reverting. No bulk replay or public DLQ endpoints.

**Phase D verification.** [ADR-020](../../decisions/ADR-020-dlq-operations.md) and the [runbook](../transcode-dlq-runbook.md) cover R04, R05 and R07. The Phase C owner transaction needed no changes. A01 assigned A02 the additional Redis LREM catch after A05 found 12D-Q3. [BUG-025](../../bug-fixes/BUG-025-dlq-operations.md) records UUID validation, static warnings, the driver regression and corrected cycle fixture (12D-Q1–Q3 and 12D-T1). [Progress](../PROGRESS.md#goal-12-phase-d) records independent verification. Leave both switches off pending Phase E and explicit activation approval.

### E - Verify the whole lifecycle and rollout

Depends on D. A04 owns /services/test/job-lifecycle.e2e-spec.ts and /services/test/jest-e2e.json only if needed. A03 owns /.github/workflows/ci.yml for an isolated PostgreSQL and Redis job with explicit no-skip assertions. A06 finalizes the runbook. Run U, I and G, then verify the new CI job alongside all four existing jobs. Repeat each scheduler, retry, worker versus callback and recovery race 20 times. Interrupt before commit, after commit, after push and before acknowledgment. Check database state, queue identities, no extra attempts and one ledger record. Distinguish injected failures from actual process restarts. Verify recovery after dependency restoration, no owner displacement and no stranded due rows under a drained test backlog. Risk is skipped integration coverage. Block activation on missing evidence. Preserve fixtures and logs without credentials. Roll back only after pausing producers, draining consumers and reconciling outstanding deadlines. No release implied.

**Phase E verification.** [ADR-021](../../decisions/ADR-021-lifecycle-ci.md) and [BUG-026](../../bug-fixes/BUG-026-lifecycle-ci.md) cover R08. A03 added the fifth job. A04 extended the existing suite without changing Jest configuration. The local report passed all 60 cases including 41 Redis and nine Phase E cases. Four tests ran 20 rounds each. Failure injection covered four handoff windows and the backlog check recovered all 105 due rows. See [progress](../PROGRESS.md#goal-12-phase-e) and [rollout checks](../transcode-dlq-runbook.md#rollout-checks). Activation remains disabled.

## Verification commands and evidence

From repository root. U is the focused baseline, extended with each new spec when present.

    npm.cmd --prefix services test -- --runInBand --no-cache --silent --runTestsByPath src/modules/videos/video.service.spec.ts src/modules/transcoder/transcoder-decoupling.spec.ts src/modules/transcoder/job-lifecycle.spec.ts

2026-12-29 audit at 1b569bf: U passed 121/121 across three suites. This only validates existing behavior. No database, Redis, fault injection, migration, broad build or new CI run in this planning pass. Existing A-T1 test typing and A-Q3 queue scan cost remain tracked under 1.1.

I requires disposable loopback JOB_LIFECYCLE_DATABASE_URL and JOB_LIFECYCLE_REDIS_URL. Require both, verify expected case counts and zero skips, isolate keys and databases and never flush shared data.

    npm.cmd --prefix services run test:e2e -- --runInBand --runTestsByPath test/job-lifecycle.e2e-spec.ts

G uses existing CI test settings in process, isolated generated outputs and installed locked dependencies.

    npm.cmd --prefix services test -- --runInBand
    npm.cmd --prefix services run build
    npm.cmd --prefix sdks/vedora-sdk run build
    npm.cmd --prefix sdks/vedora-sdk test
    npm.cmd --prefix apps/main-dashboard run build
    npm.cmd --prefix apps/landing-page run lint
    npm.cmd --prefix apps/landing-page run build
    git diff --check

## Approval record

Owner authorized audit and planning only on 2026-12-29. The owner subsequently approved the PostgreSQL design, three executions per cycle, the two delay windows, conservative callback handling, owner-only replay and retention periods above. The owner authorized the goal and phase branches, isolated worktree, implementation, testing, commit, push and CI verification for A only. [Phase A evidence](../PROGRESS.md#goal-12-phase-a) is separate from completion acceptance. Subsequent owner approvals covered integration and cleanup of A through D and execution of E through push and CI only. The owner then approved integration and cleanup of E and the goal. See [completion evidence](../PROGRESS.md#goal-12-completion). Deployment and activation require separate approval. Record each subsequent approval, revision, results, blockers, commit, exact-SHA CI links and cleanup in [progress](../PROGRESS.md). Squash accepted phases into the goal and use a regular merge into develop/v2 only after explicit approval. Update the [roadmap](../ROADMAP.md) at goal completion.
