# BUG-021 - Interrupted dispatches could remain undiscoverable

2026-12-29 - Backend / transcoder - High - [Integrated in Goal 1.1](../v2/PROGRESS.md#goal-11-completion)

## Symptoms and evidence

An old delivery could hide a newer attempt, a legacy reservation could fall outside recovery scans, and a lost Redis response left publication uncertain. These findings came from code review and disposable fixtures. Sanitized test logs distinguish two outcomes.

```text
Processing handoff unconfirmed. Retaining entry for reconciliation.
Discarding malformed processing entry.
```

## Cause, correction and evidence

A02 changed the [service](../../services/src/modules/transcoder/transcoder.service.ts) and [lifecycle guards](../../services/src/modules/transcoder/job-lifecycle.ts). See [ADR-016](../decisions/ADR-016-dispatch-recovery.md) for state eligibility, duplicate risk and rollback.

| ID | Problem | Fix and verification |
| --- | --- | --- |
| F06 | Incomplete identity checks, legacy state combinations and a fixed first page could conceal work. | Check valid main-list identities, normalize eligible rows and page by ID. Tests cover stale payloads, ambiguous owners, lost responses and work beyond 50 rows. |
| F07 | An earlier scan could precede a new owner or an intervening update. | Guard replay by state and row version. Recheck expiry and owner for retries. Tests reject a stale snapshot after the same state returns and protect renewal during competing sweeps. |
| F08 | Rejected promises alone missed zero-result pushes. Infrastructure errors could also look like malformed payloads. | Require positive publication, preserve uncertain handoffs and isolate invalid entries. Exercise zeros, interrupted claims, committed retries, exhaustion and shutdown. |
| D-Q1 | A05 found a valid delivery identity could carry the wrong input. | Use media fields returned by the atomic claim. A04 observed the stored download key and rendition selection despite stale queued metadata. |
| D-Q2 | A05 found application timestamps could disagree with database scans. | Use PostgreSQL time for dispatch and compensation. A04 skewed the local clock and checked both writes. |
| D-T1 | Seven of 181 focused tests failed after guarded replay changed reads and writes. | Model complete rows, current-state reads and ordered scans. Assert same-attempt replay preserves both counters. |
| D-T2 | Six custom claim mocks omitted fields returned after D-Q1. | Supply stored metadata in the fixtures. All 181 focused tests passed. |
| D-ENV | Docker was unavailable and a cached Ubuntu update URL returned 404. Test processes stopped during interruption. | Extracted Ubuntu release Redis 7.0.15 packages outside the repository and used disposable PostgreSQL. Restarted both on loopback and checked connectivity. |

## Reproduction and verification

Use dedicated disposable loopback services. Set `JOB_LIFECYCLE_DATABASE_URL` to a PostgreSQL connection with permission to create and drop test databases. Set `JOB_LIFECYCLE_REDIS_URL` to a `redis://` connection. Use no query parameters and supply credentials only through the test process. Run from the repository root.

```powershell
npm.cmd --prefix services run test:e2e -- --runInBand --runTestsByPath test/job-lifecycle.e2e-spec.ts
```

The [integration suite](../../services/test/job-lifecycle.e2e-spec.ts) skips without the database URL. The ten Redis cases also require the Redis URL. Confirm 23 passes and zero skips. Redis keys use a per-test prefix. Storage and media processing use test doubles in the recovery scenarios. Interruption coverage injects failures and reproduces durable states before and after publication without killing a live worker.

A04 passed all 23 cases including 20 rounds of two sweepers alongside heartbeat renewal and 20 rounds of shutdown with recovery. A05 reviewed the corrections and all additional cases. See the [finding register](../v2/plans/goal-1.1.md#finding-register) and [engineering log](../ENGINEERING_LOG.md#phase-d-dispatch-recovery).
