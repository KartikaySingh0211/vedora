# ADR-016 - Recover interrupted transcode deliveries by database identity

2026-12-29 - Goal 1.1 Phase D implementation, owner acceptance pending

## Decision

Redis can accept a push and lose the reply. Conversely, a worker can move an item to the processing list and stop before claiming its row. Matching only a video ID or treating either list as proof of delivery can strand work. Keep the existing PostgreSQL intent and at-least-once Redis transport from [ADR-013](ADR-013-transcode-dispatch.md). A new outbox would require another migration and publisher without removing duplicate deliveries. The existing row already stores the identity, reservation time and owner.

| Observed state | Action |
| --- | --- |
| Uploaded and pending for over ten seconds | Reserve the stored attempt, using one for legacy initial zero. Compensate an unconfirmed initial push only while the reservation still matches. |
| Enqueued for over fifteen minutes by default | Compare the video, attempt and stable job ID against valid main-queue deliveries. Use the update time when the enqueue time is missing. Replay a missing dispatch only after rechecking the row and its PostgreSQL `xmin` version. |
| Legacy processing/enqueued | For a stale canonical dispatch without a live lease, restore uploaded/enqueued even if already queued. Preserve the counters and avoid republishing a known delivery. Leave ambiguous identities for operator review. |
| Processing-list copy without a Redis lock | Recheck durable state. Replay an interrupted uploaded/enqueued handoff at the same identity. Retire obsolete copies or copies backed by confirmed delivery. Preserve uncertain work after infrastructure errors. |
| Processing with an expired lease | Recheck observed owner, attempt, cycle and expiry under [ADR-015](ADR-015-lease-ownership.md). Reserve the next identity before publishing, or fail an exhausted cycle. A missing lock alone cannot displace a live worker. |

The worker reserves its local polling slot before moving a job. It acknowledges a successful terminal transition or a confirmed shutdown handoff. Malformed payloads are discarded separately. An old `attempts`-only entry may identify expired work for reconciliation but cannot establish delivery or authorize a claim. A successful claim returns the stored source, resolutions and duration. Redis metadata cannot redirect execution.

## Operations and rollback

Scan in ID order, 50 rows per page. One corrupt row or an already delivered first page must not hide later candidates. Database time governs reservation and scan age. A sweep can still publish duplicates because the two stores commit independently. Matching a single PostgreSQL revision prevents stale replay after an intervening write, even if the visible state returns to its original values. The revision is internal to this comparison and never becomes an external execution identity.

Monitor backlog, rejected claims and repeated unconfirmed handoffs. Inspect mismatched IDs and missing sources against stored metadata. Main-list scans per candidate may be expensive at scale (A-Q3, A03/4.2). No throughput guarantee was measured. Retain [migration prerequisites](ADR-014-job-cycle.md#rollout). For rollback pause sweepers, preserve durable rows and both lists, reconcile outstanding attempts by exact identity and normalize eligible legacy rows before reverting to C. Preserve both counters. No D schema migration or public API change.

[Incident and test procedure](../bug-fixes/BUG-021-dispatch-recovery.md)
