# ADR-014 - Separate execution identity from recovery budget

2026-12-28 - Goal 1.1 Phase B design approved. No production activation. See [progress](../v2/PROGRESS.md).

## Decision

[BUG-019](../bug-fixes/BUG-019-job-cycle.md) tracks F03 and F04. Retain the PostgreSQL video record and [confirmed dispatch](ADR-013-transcode-dispatch.md). A single resettable counter cannot fence historical callbacks while restarting the recovery budget. A separate jobs table would add a larger migration and relay cutover.

Reserve `attempt` and `cycle_attempt` at 1/1 on upload completion. For manual retry compare owner, failed status and observed identity before reserving the next identity at cycle one. Recovery increments both once per replacement up to cycle three. Replaying an execution preserves both. Never wrap PostgreSQL integer identities. At 2147483647 a new manual attempt returns 400 and automatic recovery cannot allocate another identity. Use `vdr_job_<videoId>_<attempt>` and echo `attempt` on [signed callbacks](../api-docs/WEBHOOKS_AND_EVENTS.md#response).

Serialize contenders with an owner-scoped row lock before external completion. A conditional update alone after storage would permit repeated provider calls. The trade-off is a transaction held through storage. The five-second timeout covers lock admission only. External completion is outside PostgreSQL rollback semantics.

## Rollout

1. Before deployment, confirm every external producer can echo identities 4 and above on both completed and failed callbacks. Drain legacy writers, pending messages, in-flight workers and delayed callbacks. Old reused identities cannot be reconstructed from the video row. Defer activation if a safe boundary cannot be established.
2. With legacy writes stopped, inspect this read-only preflight on the pre-0007 schema. Any result blocks rollout pending investigation. Do not clamp counters or guess ownership.

```sql
SELECT status, enqueue_state, attempt, count(*)
FROM videos
WHERE NOT (
  (attempt = 0 AND status IN ('uploading', 'uploaded') AND enqueue_state = 'pending')
  OR (attempt BETWEEN 1 AND 3 AND status <> 'uploading')
)
GROUP BY status, enqueue_state, attempt;
```

3. Rehearse [0007](../../services/drizzle/0007_job_cycle.sql) on a disposable copy. It adds `cycle_attempt` with default zero, copies nonzero legacy identities and validates `videos_job_cycle_check`. Invalid legacy combinations abort transactional migration. Pending uploaded zero rows first dispatch at 1/1. Verify backfill, then activate compatible writers together only under separate deployment approval.
4. Before activation keep writers paused and leave the additive column unused while diagnosing migration problems. Verify old-writer compatibility before any rollback because the new check can reject old writes. After activation pause affected writers, inspect outstanding dispatches and roll forward. Never restore reset-on-retry code or rewind identities.
