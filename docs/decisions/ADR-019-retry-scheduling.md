# ADR-019 - Guarded transcode retries and terminal evidence

2026-12-30 · [Goal 1.2 Phase C](../v2/plans/goal-1.2.md) · Integrated, disabled by default. [ADR-020](ADR-020-dlq-operations.md) extends this design with quarantine and retention. [BUG-024](../bug-fixes/BUG-024-retry-scheduling.md) records the defects and evidence.

## Decision

Use the [Phase B tables](ADR-018-retry-storage.md) and [Phase A classification](ADR-017-transcode-failure-policy.md). A worker timer would lose deadlines on restart. A Redis delay queue would require a second durable write outside the PostgreSQL transaction. Keeping the decision on the video row lets every publisher obey the same clock and attempt identity.

Only the exact setting `TRANSCODE_RETRY_ENABLED=true` enables new scheduling, terminal records and extended Redis reconnects. Leave it unset through Phases D and E. With the switch off, ordinary failures and lease recovery retain Goal 1.1 behavior. Outstanding deadlines remain protected, including past-due rows. Owner replay still resolves matching history atomically.

## Enabled path

1. A worker, expired-lease sweep or eligible signed failure locks the matching processing row and rechecks its guard on update. Preserve the [lease rules](ADR-015-lease-ownership.md). Lost ownership, database failure and uncertain publication leave recovery responsible. Callback failure remains terminal because the signed payload supplies no trusted reason code.
2. For timeout, reset, throttling, temporary provider failure or expiry, reserve a replacement if the source mapping and both counters allow it. Increment both counters once. Clear execution ownership, lease and enqueue timestamp. Persist uploaded/pending and one jitter sample added to the database clock. After execution one the delay is 15–30 seconds. After execution two it is 30–60 seconds. Three executions exhaust the cycle. The identity never wraps.
3. Every four seconds a worker or monolith selects up to 50 due rows by deadline then ID. A local overlap guard skips a busy tick. Competing processes must still win the same guarded update. Manual dispatch also checks the deadline against PostgreSQL statement time, including equality. The minute sweep handles ordinary pending rows separately. A winning reservation clears the deadline before Redis publication. A zero or ambiguous push uses [same-attempt recovery](ADR-016-dispatch-recovery.md). Duplicate deliveries can occur.
4. For a terminal outcome, commit failure and a unique video/attempt record together before acknowledgment. A failed insert rolls both back. Retain an allowlisted reason and origin. Exclude source keys and raw errors. Owner retry checks the returned source mapping in the transaction and resolves a matching record before commit. Reject an unusable source with HTTP 400 and roll back. Older failures without evidence remain eligible. Publish only after commit.
5. The shared Redis client reconnects beyond five failures using jitter from half to all of a doubling cap starting at 500 ms and limited to 30 seconds. Disable offline buffering and automatic replay of unfulfilled commands. Report availability on readiness and stop reconnecting on shutdown. Caches and locks share the same outage behavior.

## Deployment and rollback constraints

Apply migration 0008 before application rollout. Drain old API and worker processes before any future coordinated activation. Mixed versions can bypass deadlines. Restart all roles with consistent settings because the Redis client captures its policy at initialization. A pause can strand deadlines by design. Inventory every non-null `retry_at` and reconcile each identity and open record before reverting to older readers. Keep the schema and evidence. No activation, deployment, automated quarantine or purge is authorized here. [Progress](../v2/PROGRESS.md#goal-12-phase-c) tracks remaining verification.
