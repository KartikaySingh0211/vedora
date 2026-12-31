# BUG-024 - Retry admission, unusable sources and terminal history

2026-12-30 · Backend / transcoder, videos and Redis · High · Resolved and [integrated in Phase C](../v2/PROGRESS.md#goal-12-phase-c). [BUG-025](BUG-025-dlq-operations.md) follows the operator controls.

## 1. Symptoms and error log

The [finding register](../v2/plans/goal-1.2.md#evidence-and-finding-register) identified immediate expiry bursts, transient failures ending work, retry history loss and a Redis client that could stay disconnected. These are code findings. No production outage was observed.

**12C-Q1**. An expired execution with no source mapping could gain a deadline that could never produce a usable delivery. **12C-Q2**. Review found that owner retry could also consume a new identity and resolve the open record despite a missing source. A04 reproduced the tab-only case on disposable PostgreSQL. Sanitized assertion excerpt from `a04-tab.log` follows.

```text
-   "attempt": 1,
-   "status": "failed",
+   "attempt": 2,
+   "status": "uploaded",
```

## 2. Root cause analysis

A delayed worker alone cannot fence manual requests or competing sweepers. A cleared last error cannot establish which terminal execution was retried. A stopped Redis client cannot recover by polling. For Q1 and Q2 the first SQL trim check removed ordinary spaces while the delivery parser rejected a wider range of whitespace. Replay also lacked a transactional mapping check.

## 3. Implementation details

Paths below start at `services/src`. [ADR-019](../decisions/ADR-019-retry-scheduling.md) describes the switch, deployment order and pause constraints.

| Finding | Correction and affected contract |
| --- | --- |
| R01, R02 | `modules/transcoder/retry-store.ts` locks the eligible row, applies typed policy once and commits a deadline or terminal disposition. Signed failures remain terminal. |
| R03, R08 | `modules/transcoder/job-lifecycle.ts`, `transcoder.service.ts` and `transcoder.processor.ts` guard admission, bound due scans and separate publication from reservation. Early manual dispatch returns 409. Compensation preserves identity. |
| R04 | `modules/videos/video.service.ts` resolves evidence with the owner's new reservation. Failure of either write rolls back both. Existing eligible failures need no historical backfill. |
| R06 | `infra/redis/redis.service.ts` bounds reconnect delays while enabled and suppresses offline command replay. Shutdown cancels reconnects. |
| 12C-Q1, 12C-Q2 | Match JavaScript delivery trimming on the locked source and keep the key out of evidence. Missing or whitespace-only mappings terminate worker and sweeper failures as `source_missing`. Owner retry returns 400 before resolution, preserving the failed row, identity and open record. |

## 4. Verification and testing

A04 ran [U and I](../v2/plans/goal-1.2.md#verification-commands-and-evidence). All 126 focused tests in `job-lifecycle.spec.ts`, `transcoder-decoupling.spec.ts` and `video.service.spec.ts` passed. All 43 cases in `services/test/job-lifecycle.e2e-spec.ts` passed on disposable PostgreSQL and Redis with zero skips. They cover deadline boundaries, clock skew, competing schedulers, a 50-row limit, stale callbacks, lease renewal, rollback, zero push, cycle and identity exhaustion. Null, spaces, tab and nonbreaking space each preserve open evidence and prevent publication on rejected replay. A05 passed the corrected revision.

Service recreation simulated restart. A loopback proxy dropped six real connections with shortened reconnect waits to exercise cache and lock recovery. These checks do not measure production outage timing. The test-inclusive compiler still reports the ten existing A-T1 diagnostics. R05 and remaining R07 controls belong to D. R08 rollout and CI coverage remain with E. See the [engineering log](../ENGINEERING_LOG.md#goal-12-phase-c).
