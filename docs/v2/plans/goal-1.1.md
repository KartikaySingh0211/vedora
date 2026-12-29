# Goal 1.1 — Reliable job lifecycle and state management

Revision 1 · 2026-12-28 · baseline 6bd62d8 · **COMPLETE** · [Owner acceptance and integration](../PROGRESS.md#goal-11-completion)

Make each accepted transcode traceable to one durable current attempt. Reject stale writers, avoid false delivery acknowledgments and leave interrupted handoffs discoverable. Preserve the five public video statuses, Redis lists, worker topology and existing three-attempt recovery budget. This proposal covers persisted lifecycle decisions. Retry scheduling and DLQ belong to 1.2, broader crash recovery and R2 artifact consistency to 1.3, shutdown redesign to 1.4. No exactly-once delivery claim.

## Evidence and exposure

Paths below are relative to services/src unless stated otherwise. These are code findings and possible interleavings, not production incident reports.

| Path and lines | Existing behavior | Gap |
| --- | --- | --- |
| database/schema.ts 76–102, services/drizzle/0006_chunky_firebrand.sql | videos stores public status, enqueue state, attempt, dispatch ID or owner token, timestamps and error. Migration seeds legacy processing rows without a lease. | Typed text does not enforce legal combinations. Null leases need explicit classification. |
| modules/videos/video.service.ts 257–381 | Owner lookup, multipart completion, video update and playlist increment precede post-commit dispatch. Sequential repeats short-circuit. | Update filters by ID alone. Two readers can pass the initial check and increment twice. |
| modules/transcoder/transcoder.controller.ts 87–127 and transcoder.service.ts 111–181 | Authenticated manual trigger supplies a constructed key and always returns enqueued. Claim accepts pending or old timestamps by video ID. | Missing owner/status predicate. Terminal rows also use pending. An old dispatch timestamp can let a request replace live ownership. |
| infra/redis/redis.service.ts 253–261 and transcoder.service.ts 159–181, 245–261, 1175, 1273, 1363–1395 | RPUSH resolves to zero on disconnect or error. Callers assume success unless it throws. | False success, premature processing-list removal and delayed or missing recovery. Broad catch also removes entries on infrastructure errors. |
| modules/videos/video.service.ts 389–440 and modules/transcoder/dto/transcoder-webhook.dto.ts 68–75 | Manual retry resets attempt to zero then dispatches attempt one. Webhook identifies a positive attempt. | Delayed callbacks can match a later run. Concurrent retry loser can dereference an absent returned row. |
| modules/transcoder/transcoder.service.ts 302–370, 558–580, 601–616, 764–850, 962–1029 | Claims check attempt. Worker failure checks live lease. Renewal and ready use token without expiry. Webhooks can finish after expiry. | Claim ignores dispatch identity. Expired owners can renew or race callbacks. Ready can retain a lease. |
| Same service 1111–1215, 1230–1294, 1313–1396 | Recovery writes processing/enqueued, while stale dispatch lookup requires uploaded/enqueued. Queue presence compares video ID alone. Pending scan assumes attempt one. | A lost recovery push can strand the new attempt. Recovery writes do not consistently recheck lease expiry at mutation time. |

ADR-012, architecture section 7 and docs/ENGINEERING_LOG.md lines 1493–1498 describe worker separation, owner tokens and monotonic fencing. Retain those foundations and close the discrepancies above.

Baseline command from repository root

    npm.cmd --prefix services test -- --runInBand --no-cache --silent --runTestsByPath src/modules/videos/video.service.spec.ts src/modules/transcoder/transcoder-decoupling.spec.ts

Exit 0, 2 suites, 61 passed, 0 failed. The decoupling suite mocks Redis success at line 64 and rejection at 245. It does not establish the real zero-return behavior or PostgreSQL race outcomes. No live services, migrations or full regressions run for planning.

## Options and proposed decision

| Option | Benefit | Cost or limitation |
| --- | --- | --- |
| Patch individual predicates | Smallest immediate diff | Leaves conflicting attempt semantics and duplicated transition rules |
| Centralize conditional updates on videos, retain Redis delivery | Reuses indexed durable state and existing worker protocol | Requires one additive counter, coordinated rollout and reconciliation |
| Separate jobs, attempts and transactional outbox | Full history and durable publication intent | More migrations, relay operations and dual-write cutover than this goal needs |

Recommend the second option. Keep attempt monotonic per video and add cycle_attempt for the existing three-attempt budget. A manual retry starts cycle_attempt at one and advances attempt. Recovery advances both once. Re-delivery and graceful handoff preserve both. Existing callback producers must echo the dispatched attempt, including values above three. Verify this before cutover. Historical reused numbers cannot be reconstructed from the current row. Drain legacy jobs and outstanding callbacks or defer cutover until a safe boundary is established.

### Proposed transition contract

| Event | Required state and guard | Result |
| --- | --- | --- |
| Complete upload | Owner, uploading, serialized completion | uploaded/pending, first attempt reserved, playlist counted once |
| Manual retry | Owner, failed, observed attempt | uploaded/pending, new identity, error cleared |
| Reserve delivery | uploaded/pending, expected attempt | uploaded/enqueued with stable ID and timestamp. This records intent, not proof of delivery. |
| Claim | Matching video, attempt, enqueued state and stable ID | processing/processing, unique owner and live lease |
| Renew or release | Same current owner, attempt and live lease | Extend lease or return to uploaded/enqueued for shutdown |
| Worker result | Same guard as renewal | ready or failed, pending marker inert, no owner or lease |
| Signed callback | Matching processing attempt, no live local lease | Same terminal cleanup. Exact duplicate success is a read-only acknowledgment. |
| Recover | Recheck observed owner, attempt, state and expired lease in one write | uploaded/pending for next attempt or failed at budget limit |

Use PostgreSQL time consistently. Live means strictly later than the decision time. Equality is expired. Preserve the signed external callback path for eligible ownerless processing jobs. Quarantine ambiguous legacy records for review. Never infer authority from a Redis miss. Only explicit retry leaves failed. Ready is final. A zero-row update must be classified as duplicate, conflict, missing or superseded before side effects.

## Phased execution

All source paths below use services/src/modules as base unless explicitly rooted. T means transcoder/transcoder.service.ts, V means videos/video.service.ts, L means proposed transcoder/job-lifecycle.ts. A02 owns listed production paths exclusively. A04 owns tests, including videos/video.service.spec.ts and transcoder/transcoder-decoupling.spec.ts throughout. A05 reviews read-only. A06 updates affected docs after PASS. A01 integrates and records approvals. Serialize edits to shared files.

### A — Make dispatch and responses truthful

No predecessor. A02 owns T and transcoder/transcoder.controller.ts. Keep the shared Redis adapter unchanged. Validate owner and uploaded state in the conditional reservation, derive payload from stored metadata and distinguish queued, already queued, conflict, unavailable and missing. Check positive RPUSH results at every call. Retain recoverable intent on uncertain delivery. Never remove the only recoverable record on a failed handoff.

Acceptance: disconnected, zero, thrown and positive push cases at initial dispatch, reconciliation and shutdown. Only confirmed delivery reports new success. Duplicate current dispatch is idempotent. Missing or foreign video returns 404, invalid state 409, unavailable queue 503. No mutation for terminal or live processing rows. A04 adds transcoder/transcoder.controller.spec.ts. Run baseline plus controller suite. Risk: clients relying on unconditional 202. Document responses and verify consumers before release. Rollback: pause manual dispatch and reconcile uncertain deliveries before restoring prior application.

### B — Serialize entry and preserve attempt identity

Requires A acceptance. A02 owns V, T, L, services/src/database/schema.ts, services/drizzle/0007_job_cycle.sql and services/drizzle/meta/{0007_snapshot.json,_journal.json}. Verify next migration slot and driver transaction support first. Serialize completion before multipart side effects, conditionally update and count only the winner. Handle losing retries explicitly. Backfill cycle_attempt from valid existing counts, flag anomalies and support legacy initial zero. Switch budget comparisons, pending scans and payload construction together.

Acceptance: two concurrent completions count once, two retries reserve once, old callbacks cannot finish the new run, attempts above three retain a fresh three-attempt cycle. Rehearse migration on empty and populated disposable databases. A04 owns services/test/job-lifecycle.e2e-spec.ts. Run baseline and integration command below. Risk: mixed writers, historical callbacks and locks across storage calls. Bound contention and test timeout behavior. Drain old writers before activation. Rollback before activation leaves the additive column unused. After activation pause writers and roll forward without resetting identities.

### C — Enforce ownership and terminal transitions

Requires B acceptance. A02 owns T and L. Route claim, heartbeat, shutdown release, worker, callback and exhausted recovery transitions through shared guarded updates. Clear transient metadata consistently. Validate attempt before duplicate callback acknowledgment.

Acceptance: rejected wrong ID, stale token, wrong attempt and expired renewal leave rows unchanged. A valid owner wins once. At lease equality and in simultaneous callback/worker races only one terminal write succeeds. Test signed external completion, failure, duplicate success and shutdown handoff. A04 adds transcoder/job-lifecycle.spec.ts. Run baseline, lifecycle suite and integration command. Risk: slower workers lose leases. Stop affected consumers and reconcile expired ownership before reverting transition code to B.

### D — Reconcile interrupted handoffs and verify the whole lifecycle

Requires C acceptance. A02 owns T and L. Reconcile exact dispatch identities, normalize eligible legacy processing/enqueued rows and compare state again at recovery commit. Separate malformed payload handling from infrastructure failures. Preserve replayable intent until the next state is durable.

Acceptance: exercise process interruption before and after push, zero results, old queue entries, two sweepers, concurrent heartbeat, exhausted budget and shutdown. After dependencies recover and the existing scan thresholds elapse, each eligible fixture is discoverable on the next applicable sweep, with one current attempt and no live owner displaced. Repeat races 20 times against isolated PostgreSQL and Redis. A04 extends the integration suite. Run all checks below. Risk: duplicate delivery. Pause sweepers, retain durable rows and reconcile by identity before reverting to C.

## Verification and approval record

From root, use the baseline command and add named suite paths after --runTestsByPath. For B onward run the proposed isolated integration suite with disposable fixtures only.

    npm.cmd --prefix services run test:e2e -- --runInBand --runTestsByPath test/job-lifecycle.e2e-spec.ts
    npm.cmd --prefix services test -- --runInBand
    npm.cmd --prefix services run build
    git diff --check

Run full regression and build in an isolated workspace per phase. Inspect generated Swagger and build outputs. A06 owns affected docs/ARCHITECTURE_AND_SYSTEM_DESIGN.md, docs/ENGINEERING_LOG.md, docs/api-docs/SCHEMAS_AND_MODELS.md, docs/openapi.json and a new numbered ADR after decision acceptance. Follow incident logging rules where applicable. Missing live prerequisites mean BLOCKED for those criteria. Require A04 and A05 PASS, documentation review, final regression and human acceptance per PLANS.md. Never advance automatically.

2026-12-28 — Human approved v1, the recommended approach and execution of A only. [A verification passed](../PROGRESS.md) with 296 backend tests and a successful build. [ADR-013](../../decisions/ADR-013-transcode-dispatch.md) records the implemented dispatch decision. Subsequent owner approvals covered Phase A integration and cleanup.

2026-12-28 - The owner approved Phase B at 9723475 through branch publication. See [progress](../PROGRESS.md) for ownership, verification and scope. No deployment, merge or Phase C approval. Rollback before activation leaves the additive schema unused only with writers stopped. The new check can reject legacy writers, so restore compatible constraints before resuming them. After activation preserve high-water identities and roll forward.

2026-12-29 - Phase B integrated at 211ea3b. Owner authorized C through push and CI only. See [progress](../PROGRESS.md) and [ADR-015](../../decisions/ADR-015-lease-ownership.md). No merge or D approval.

2026-12-29 - Phase C integrated at ba55fee. The owner approved D only through push and CI from b6532e6. [Progress](../PROGRESS.md) records ownership. For D, set both disposable service URLs using the [integration procedure](../../bug-fixes/BUG-021-dispatch-recovery.md#reproduction-and-verification). Missing Redis coverage blocks acceptance. See [ADR-016](../../decisions/ADR-016-dispatch-recovery.md). Acceptance and merge remain pending.

## Finding register

| ID | Evidence and consequence | Planned correction and owner |
| --- | --- | --- |
| F01 | Redis adapter resolves zero on failure. Dispatch, shutdown and recovery can acknowledge absent work. | A02/A require positive pushes and preserve replayable intent. |
| F02 | Manual route constructs a storage path and returns 202 without an owner/status guard or delivery evidence. | A02/A scope the reservation, use stored metadata and classify outcomes. |
| F03 | Manual retry resets identity, allowing historical callbacks to match a new cycle. Concurrent retry can return no row. | B implemented. Conditional retry advances identity and restarts cycle_attempt. Concurrent loser returns 400. Verified through attempt six on PostgreSQL. |
| F04 | Two completion readers can both update by ID and increment accounting. | B implemented. Lock the owned video before storage. Only the winner counts. Tested contention timeout and concurrent completion on PostgreSQL. |
| B-T1 | The E2E Jest configuration failed loading ESM Nest dependencies. | A04 aligned the transform allowlist with the unit config. Seven PostgreSQL tests passed. |
| F05 | Claim omits dispatch identity. Renewal and success omit live lease checks. Success may retain a lease. | C implemented guarded writes and cleanup. See [BUG-020](../../bug-fixes/BUG-020-lease-ownership.md) for C-Q1 through C-Q4 and C-T1 through C-T2. |
| F06 | Recovery can leave processing/enqueued outside stale dispatch scans. Queue comparison uses video ID alone. | D reconciles exact attempts and eligible legacy rows across pages. [BUG-021](../../bug-fixes/BUG-021-dispatch-recovery.md) traces D-Q1, D-Q2, D-T1, D-T2 and D-ENV. |
| F07 | A sweeper decision can predate a renewed lease. | C rechecks ownership and database expiry on retry and exhaustion. D checks the observed row version before replay. A04 verified stale snapshot rejection. |
| F08 | Rejection-only Redis failure mock misses resolved zero. | A04/A test adapter outcomes and queue ordering. A04/D verified 20 rounds each of concurrent sweeps with renewal and shutdown recovery on PostgreSQL and Redis. |
| A-Q1 | First QA review found mixed-case route UUIDs could produce Redis identities inconsistent with stored UUIDs. | A02/A publish and look up the stored ID. A04 test both paths. |
| A-Q2 | A database error during compensation could mask unconfirmed delivery as HTTP 500. | A02/A isolate compensation failure, preserve 503 and log safely. A04 test double failure. |
| A-Q3 | Duplicate confirmation scans the full Redis list. Work and bytes grow with queue depth. | A03/4.2 measure under load before selecting a bounded lookup or index. Open performance risk. |
| A-T2 | First integrated run failed the exhausted-attempt assertion. Default fixture supplied attempt one for a different video. | A04/A corrected the two recovery fixtures in transcoder-phase1-regression.spec.ts, retained assertions and added a mismatch no-op test. See [BUG-018](../../bug-fixes/BUG-018-transcode-dispatch.md). |
| A-T1 | Test-inclusive TypeScript check exits 2 at baseline 6bd62d8 and during A. One private type import in transcoder-live-e2e.spec.ts (TS2459) and nine possibly undefined route accesses in swagger.spec.ts (TS18048). | A04/4.1 track test typing. Import the defining type and explicitly narrow route operations in a separately authorized change. Production build excludes specs. |
