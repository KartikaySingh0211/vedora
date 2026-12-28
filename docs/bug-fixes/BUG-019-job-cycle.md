# BUG-019 - Reused execution identities and concurrent upload completion

2026-12-28 - Vedora engineering team - Backend / Videos and transcoder - Critical - Phase B integrated in [PR #4](https://github.com/KartikaySingh0211/vedora/pull/4)

## Symptoms and evidence

[F03 and F04](../v2/plans/goal-1.1.md#finding-register) were identified by code audit. No production incident is asserted. Manual retry could reuse attempt one, making delayed callbacks ambiguous. Two completion requests could both pass the initial check and repeat storage and playlist accounting. Test evidence includes SQLSTATE `23514` for invalid backfill under `videos_job_cycle_check` and the expected admission response `Upload completion busy. Retry later.` for lock timeout `55P03`.

## Causes and corrections

- F03. Retry reset the same counter used for identity and exhaustion. [Migration 0007](../../services/drizzle/0007_job_cycle.sql), Drizzle schema and metadata introduce a separate cycle count. In services/src/modules, transcoder/job-lifecycle.ts allocates identities and dispatch IDs. videos/video.service.ts conditionally reserves the next failed execution and clears transient metadata. A losing retry returns 400. transcoder/transcoder.service.ts uses both counters for recovery, accepts the legacy attempts field as fallback, and checks attempt and master key before acknowledging duplicate ready callbacks. The job DTO documents this distinction.
- F04. The earlier read did not serialize provider work. VideoService locks the owned row before multipart completion, guards the first transition and counts only the winner. Duplicate completions read the committed video. videos/video.controller.ts documents contention 503 and retry responses. A slow storage call can hold the transaction beyond five seconds. A storage success followed by rollback still requires reconciliation.
- B-T2. The first integrated run passed 296/297. The exhausted recovery fixture in transcoder-e2e.spec.ts lacked the new cycle count. A04 set `cycle_attempt: 3` and preserved the exhaustion assertion.

## Verification and prevention

A04 reported 146 targeted tests and seven PostgreSQL 16.16 tests passing. A05 passed review. The [integration suite](../../services/test/job-lifecycle.e2e-spec.ts) tests legacy backfill, invalid failed counters -1, 0 and 4, concurrent completion, lock contention, concurrent retry, stale callbacks and the 4-6 recovery cycle. Redis and multipart storage are mocks. External producers and production infrastructure were not exercised.

Set `JOB_LIFECYCLE_DATABASE_URL` privately for a dedicated disposable local PostgreSQL instance with permission to create and drop databases. Use localhost, 127.0.0.1 or IPv6 loopback without URL options. The suite skips without the variable and creates and drops a random database per case. services/test/jest-e2e.json permits transforms for Nest config and schedule modules. From the repository root run

    npm.cmd --prefix services run test:e2e -- --runInBand --runTestsByPath test/job-lifecycle.e2e-spec.ts

See [rollout and rollback](../decisions/ADR-014-job-cycle.md#rollout), [API contract](../api-docs/README.md), [architecture](../ARCHITECTURE_AND_SYSTEM_DESIGN.md) and [final evidence](../v2/PROGRESS.md). No deployment or production migration was performed.
