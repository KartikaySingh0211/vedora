# BUG-026 - Lifecycle coverage could be absent from a passing build

2026-12-31 · CI / transcoder · High · Resolved and [integrated](../v2/PROGRESS.md#goal-12-completion). The following evidence records the original 60-case gate. [ADR-022](../decisions/ADR-022-durable-evidence.md) adds eight storage cases.

## 1. Symptoms and evidence

[Finding R08](../v2/plans/goal-1.2.md#evidence-and-finding-register) identified a verification gap. The previous four jobs omitted the dedicated integration suite. Its outer group uses `describe.skip` without a PostgreSQL endpoint. The nested handoff group also skips without Redis. No production outage or failing deployment was observed. The corrected report checker produced this sanitized output locally.

```text
Verified lifecycle cases { total: 60, redis: 41, phaseE: 9 }
```

## 2. Root cause

Neither the ordinary backend tests nor a zero exit status from a partially selected suite established that both dependencies participated. Single successful handoffs also left transaction and acknowledgment windows untested under repeated contention.

## 3. Implementation

A03 added the [isolated service job and coverage assertions](../../.github/workflows/ci.yml) described in [ADR-021](../decisions/ADR-021-lifecycle-ci.md). A04 added nine scenarios to the [existing integration suite](../../services/test/job-lifecycle.e2e-spec.ts). No Jest configuration change was required.

| Exercise | Evidence required |
| --- | --- |
| Two schedulers, 20 rounds | One reservation, one matching delivery and unchanged retry identity |
| Two owner retries and one foreign retry, 20 rounds | One winner, 400 for the losing owner request, 404 for the foreign request and one resolved record |
| Worker versus signed failure, 20 rounds | Alternating live and expired leases select one terminal writer and one open record |
| Competing recovery scans, 20 rounds | One expired attempt retires while the renewing owner keeps its lease and identity |
| Before commit | A deferred trigger rejects the insert at commit. The processing copy survives rollback. Removing the trigger and expiring the lease permits recovery. |
| After commit, before publication | A rejected enqueue leaves the replacement pending and the previous record resolved. Recovery publishes the reserved identity. |
| After push | A lost response allows duplicate delivery. One execution writes one terminal record. |
| Before acknowledgment | Failed removal retains the copy. Reconciliation clears it without changing the failed row or its evidence. |
| Redis availability restored | After simulating a disconnected adapter, 50 compensated rows recover and due scans publish 50 then five. All 105 rows have matching queue identities, no deadlines and no additional attempt. |

## 4. Verification and residual risk

A04 ran [U and I](../v2/plans/goal-1.2.md#verification-commands-and-evidence). All 128 focused tests and 60 integration tests passed with no skips. The 80 race rounds occur inside four tests. A03 rejected 11 negative synthetic reports and verified the original job definitions and triggers. A01 verified the checker against the actual report. A05 passed independent review. See the [engineering log](../ENGINEERING_LOG.md#goal-12-phase-e).

These are controlled failure injections on disposable services. They do not prove application process restart behavior or production throughput. A-T1 retains ten baseline test-inclusive TypeScript diagnostics. A01 must verify all five jobs on the pushed revision before integration. Follow the [rollout gates](../v2/transcode-dlq-runbook.md#rollout-checks) before activation.
