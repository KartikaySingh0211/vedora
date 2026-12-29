# BUG-020 - Stale transcode ownership and terminal writes

2026-12-29 - Backend / transcoder - High - Phase C integrated in PR #5. See [BUG-021](BUG-021-dispatch-recovery.md) for subsequent recovery checks.

## Symptoms and evidence

Code review found paths for a delayed worker to renew, finish or requeue after expiry. Ready rows could retain a lease. Sanitized test excerpt from an invalid delivery is `Invalid dispatch identity for video <id>. Skipping.` This is test and review evidence, with no production incident asserted.

## Causes, fixes and verification

A02 implemented [shared SQL guards](../../services/src/modules/transcoder/job-lifecycle.ts) and [service transitions](../../services/src/modules/transcoder/transcoder.service.ts) under [ADR-015](../decisions/ADR-015-lease-ownership.md). A05 returned the first three review findings. A01 identified the degraded heartbeat gap. A02 corrected them before A04 verification and A05 re-review.

| ID | Problem and cause | Correction and evidence |
| --- | --- | --- |
| F05 | Claim overlooked stable identity. Token-only writes could outlive the lease. Terminal cleanup differed by path. | Require the exact dispatch and live worker guard, guard shutdown publication and normalize terminal fields. Stale credentials leave rows unchanged. Races choose one terminal writer. Signed duplicates require matching attempt and key. |
| F07 | A recovery scan could predate renewal or owner change. | Recheck both states, owner, attempt, cycle and expired lease on retry and exhaustion. Reject stale observations. Queue reconciliation remains separate. |
| C-Q1 | Reusing callback eligibility allowed a Redis miss to consume an external job without a lease. | Require a real expired lease for recovery. Cycles one and three survive stale deliveries and accept signed completion. |
| C-Q2 | An update could calculate expiry before waiting for a row lock. | Read the clock after locking. A blocked claim receives a full lease and a renewal blocked past expiry writes nothing. |
| C-Q3 | An exception during claim or the subsequent read could leak a lock or heartbeat. | Protect setup with cleanup. Injected errors release acquired locks and leave no timer renewing the row. |
| C-Q4 | The Redis acquisition branch skipped database renewal in degraded mode. | Renew the database independently when acquisition was unavailable. Timer tests verify no renewal or release of an unowned Redis lock. Uploads still require ownership. |
| C-T1 | Local dashboard prerender lacked the Clerk test key. | Reuse workflow dummy values in the build process. Dashboard build passed without changing app configuration. |
| C-T2 | The first transcoder run failed 24 tests. Fixtures lacked stable IDs or attempts and assumed a rewritten attempt, JavaScript lease checks or unconditional shutdown release. | Supply valid deliveries, check terminal cleanup and conditional writes, and interrupt real execution during download. All 181 transcoder tests passed. |

## Verification and limits

A04 ran 112 baseline tests and 181 transcoder tests, with overlap. [Ownership tests](../../services/src/modules/transcoder/job-lifecycle.spec.ts) cover timer and shutdown behavior. [PostgreSQL integration](../../services/test/job-lifecycle.e2e-spec.ts) passed 13 cases with simulated Redis and storage. Equality uses a fixed instant in generated predicates. Row locks, blocked writes and competing transitions run on real disposable PostgreSQL. See the [finding register](../v2/plans/goal-1.1.md#finding-register) and [rollback guidance](../decisions/ADR-015-lease-ownership.md#operational-consequences).
