# BUG-027 — Waiting for a row lock shortened evidence leases

2026-12-31 · Backend / PostgreSQL · High · Resolved in [Phase A](../v2/PROGRESS.md#goal-13-phase-a) and integrated. Finding 13A-Q1.

## 1. Symptoms and sanitized evidence

A05 identified a possible expired-on-arrival claim while reviewing [Goal 1.3 A](../v2/plans/goal-1.3.md). A04 added contention checks to the upload and cleanup cases. A01 reproduced both failures on disposable PostgreSQL. Sanitized assertion excerpt from the focused run follows.

```text
Tests: 2 failed, 60 skipped, 6 passed, 68 total
-     "full": true,
+     "full": false,
at blockedReclaim
```

The name filter excluded the 60 older cases only for reproduction. No production incident was observed.

## 2. Root cause

The claim UPDATE could compute its projected deadline before waiting on a locked row. A competing transaction holding only a row lock could release it without changing the version. The waiting writer could then succeed with less than a full lease. A long enough wait could allow immediate reclaim. A version check alone cannot measure time spent blocked.

## 3. Correction

A02 added explicit row locking in [upload-session.store.ts](../../services/src/modules/videos/upload-session.store.ts) and [artifact.store.ts](../../services/src/modules/transcoder/artifact.store.ts). Claims and completions use the same per-store lock helper before evaluating the guarded update. The version, expiry, open-state and cleanup due-time checks remain. [ADR-022](../decisions/ADR-022-durable-evidence.md) describes caller obligations and rollback.

## 4. Verification

The [lifecycle spec](../../services/test/job-lifecycle.e2e-spec.ts) holds the row unchanged with SELECT FOR UPDATE, observes a waiting connection via pg_blocking_pids, samples database time just before release and requires expiry at least 60 seconds after that sample. Both paths failed before the fix and passed afterward. Run the [U and I commands](../v2/plans/goal-1.3.md#verification-and-approval) against disposable endpoints, adding `--testNamePattern "Goal 1.3 A"` to I only for diagnosis. A04 passed 128 focused and all 68 integration cases without skips. A05 passed re-review.

The test measures time at acquisition. Later work inside the transaction still consumes lease time. Keep transactions short and recheck ownership before later external outcomes are applied. See the [engineering log](../ENGINEERING_LOG.md#goal-13-phase-a).
