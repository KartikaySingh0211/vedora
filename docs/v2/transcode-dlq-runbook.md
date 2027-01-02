# Transcode dead-letter review

[Goal 1.2 D](plans/goal-1.2.md) · [ADR-020](../decisions/ADR-020-dlq-operations.md) · [BUG-025](../bug-fixes/BUG-025-dlq-operations.md)

Use a read-only PostgreSQL role on a database with migration 0008. Keep identifiers inside the authorized operator session. Share aggregate counts and reason codes only. Never export payloads, digests, storage keys, owner tokens or credentials. This procedure grants no deployment or activation approval. Both `TRANSCODE_RETRY_ENABLED` and `TRANSCODE_DLQ_PURGE_ENABLED` default off.

## Measure the backlog

Use one short repeatable-read, read-only transaction for a consistent report. Close it promptly. An empty ledger can also mean the writer is disabled or that the failures predate activation. Check writer configuration before interpreting a zero count.

```sql
SELECT count(*) AS open_count,
       statement_timestamp() - min(created_at) AS oldest_open_age
FROM transcode_dead_letters
WHERE resolved_at IS NULL;
```

```sql
SELECT reason, count(*) AS open_count
FROM transcode_dead_letters
WHERE resolved_at IS NULL
GROUP BY reason ORDER BY reason;
```

```sql
SELECT source, reason, count(*) AS distinct_faults,
       statement_timestamp() - min(created_at) AS oldest_age
FROM transcode_quarantine
GROUP BY source, reason ORDER BY source, reason;
```

Quarantine counts all retained distinct evidence keys, including entries older than seven days when purge is paused or delayed. Repeated acknowledgments do not refresh the timestamp. There is no reliable video identity for a malformed entry. Never replay or attribute it. Investigate producer format and connectivity using sanitized diagnostics.

## Page through open attempts

Run the first page once. Keep all six fractional digits in the UTC cursor. Do not round-trip the timestamp through a millisecond date object.

```sql
SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_time,
       video_id, attempt, cycle_attempt, origin, reason
FROM transcode_dead_letters
WHERE resolved_at IS NULL
ORDER BY created_at, video_id, attempt
LIMIT 50;
```

Bind the last row's `cursor_time`, `video_id` and `attempt` as `$1`, `$2` and `$3` in a parameterized client. Repeat until empty. Equal timestamps are ordered by UUID and attempt. Start a new report from page one after the snapshot closes.

```sql
SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_time,
       video_id, attempt, cycle_attempt, origin, reason
FROM transcode_dead_letters
WHERE resolved_at IS NULL
  AND (created_at, video_id, attempt) > ($1::timestamptz, $2::uuid, $3::integer)
ORDER BY created_at, video_id, attempt
LIMIT 50;
```

## Decide whether to retry

1. Confirm the cause has cleared. Check source mapping and media for permanent failures, provider health for transient errors, and worker health for expired leases. Escalate unknown and callback failures for investigation. Never change ledger rows, enqueue a stored payload or bulk replay.
2. Only the current authenticated owner can request [a single retry](../api-docs/README.md) through `POST /api/v1/videos/:id/retry`. Refresh status first. A successful reservation starts a fresh cycle using current metadata and resolves the matching open attempt in the same transaction. HTTP 200 can precede confirmed queue delivery. Do not resubmit on a delayed push.
3. On 400 refresh state and check for a competing retry, missing source, exhausted identity or insufficient active quota. For a quota denial verify that the failed attempt and its letter remain open. Release capacity through normal operations before retrying. A 404 conceals foreign or missing videos. Stop and verify access through normal channels. Never bypass ownership checks. For an uncertain response, inspect current state before requesting further action.

## Review playlist and deletion evidence

After migration 0012, use the internal [PlaylistService](../../services/src/modules/playlist/playlist.service.ts) in an authorized service context. Call `await playlistService.reportMembershipDrift(userId)` for one verified owner. There is no public endpoint. The query returns one snapshot of that owner's existing playlists. Review every `playlistId` with `needsReview`.

- Compare `storedTotal` against `countedTotal`, the number of matching live membership proofs. Any difference triggers review.
- `unverifiedTotal` combines non-uploading videos missing matching proof and prior deletion reviews with unresolved membership. A positive value triggers review even when totals agree. Do not add it to the confirmed count. Escalate historical evidence to the project owner before any repair.
- For a deletion conflict, inspect owner, membership, stored count and pending object claims together. Rollback may leave no new review row. Inspect `video_deletion_reviews` separately for unresolved storage, including videos with no surviving playlist. Restrict access to object references. Never infer a backend from a name, replay a signed URL or delete an object from an intent alone. Preserve sessions and staged inventories for Phase E.

Follow [ADR-025](../decisions/ADR-025-quota-deletion.md#deployment-and-rollback) if lock waits grow or evidence disagrees. [BUG-030](../bug-fixes/BUG-030-quota-deletion.md) records the timeout policy gap.

## Rollout checks

These checks guide an explicitly approved rollout. Phase E alone grants no deployment, activation or purge authority.

1. Match the candidate SHA and branch to the intended deployment. Verify all five jobs, including **Transcode Lifecycle (PostgreSQL & Redis)**. Require [the full report](../decisions/ADR-021-lifecycle-ci.md) with 92 passing cases, including 41 Redis cases, nine Goal 1.2 E cases within Redis and eight [Goal 1.3 A storage cases](../decisions/ADR-022-durable-evidence.md) plus eight distinct [Goal 1.3 B upload cases](../bug-fixes/BUG-028-recoverable-uploads.md), eight [Phase C publication cases](../bug-fixes/BUG-029-artifact-publication.md) and eight [Phase D consistency cases](../bug-fixes/BUG-030-quota-deletion.md) outside Redis. Verify migration 0012 before admitting Phase D code. Before admitting new writers verify the [private origin and player prerequisites](../decisions/ADR-024-artifact-publication.md#deployment-and-rollback). Stop on missing or skipped evidence. [BUG-026](../bug-fixes/BUG-026-lifecycle-ci.md) describes what was injected and what remains unproven.
2. Verify migration 0008 and check that every API, worker and monolith understands deadlines. Drain older writers before enabling retry handling anywhere. Record baseline open counts, oldest age and reasons with the queries above. Keep retention disabled.
3. After activation approval, use a consistent retry setting across writers. Check that due work progresses, live leases stay with their owners and repeated deliveries do not advance attempts. Compare counts and oldest ages with the baseline. Investigate persistent growth, stranded deadlines or missing evidence before proceeding.
4. Enable purge only with separate approval after checking retention cutoffs and outstanding investigations. Validate that open records remain. A disabled purge can leave records beyond their cutoff.

### Stop conditions

On unexpected publication, owner displacement or unexplained history loss, pause producers, disable purge and drain consumers. Preserve queue copies. Reconcile each outstanding deadline, attempt, lease and open record before reverting any writer. An older writer can dispatch early. Keep deadline-aware binaries in place until outstanding work is accounted for. Escalate unresolved handoffs instead of manually requeuing or deleting records. Repeat candidate verification before resuming.

## Retention and rollback

With retry handling enabled, both the poller and sweeper persist evidence before removing malformed processing entries. A failed write leaves the copy for reconciliation. After an unconfirmed removal, restore Redis availability and let recovery deduplicate the next observation. With retry handling disabled the prior discard behavior remains.

Only when both switches equal `true` do workers and monoliths attempt cleanup each minute. Each invocation removes at most 100 resolved records older than 720 hours since resolution and 100 quarantine records older than 168 hours since creation. Backlogs and locks can extend retention. Open attempts remain until resolution or video deletion. Deleting a video cascades its history.

If retention appears incorrect, disable purge first across workers, allow any in-flight statement to finish and recheck counts. Deletions cannot be undone by changing a switch. Preserve open attempts, reconcile by video and attempt and follow [the scheduler rollback procedure](../decisions/ADR-019-retry-scheduling.md) before reverting writers. Drain consumers before disabling quarantine to avoid losing pending evidence.
