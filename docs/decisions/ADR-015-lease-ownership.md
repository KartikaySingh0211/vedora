# ADR-015 - PostgreSQL decides transcode ownership

2026-12-29 - Goal 1.1 Phase C. Approved through publication. [Acceptance and deployment remain separate](../v2/PROGRESS.md).

## Decision

[BUG-020](../bug-fixes/BUG-020-lease-ownership.md) records stale writes and ambiguous ownership. Keep [Phase B identity](ADR-014-job-cycle.md) and guard each transition in PostgreSQL. A Redis lookup or an application clock can go stale before a write. A separate job table would add another migration and a second source of state.

| Actor | Write condition | Result |
| --- | --- | --- |
| Claim | Valid attempt and matching `vdr_job_<videoId>_<attempt>` in payload and uploaded/enqueued row with no lease | Set both states to processing. Assign a unique token and 60 seconds from the post-lock database clock. |
| Worker | Both processing states, same attempt and token, lease strictly later than PostgreSQL time after row lock | Extend the lease, release to uploaded/enqueued on shutdown, or finish ready/failed. Only a winning release republishes the original job. |
| Signed callback | Both processing states and matching attempt. Either owner and lease are both absent or the lease has expired, including equality. | Complete or fail. Recheck a lost completion against the stored attempt and master key before acknowledging an exact replay. |
| Recovery | Both processing states, same observed owner, attempt and cycle, and an actual expired lease | Reserve the next eligible dispatch or fail an exhausted cycle. A missing Redis lock alone grants no authority. |

Ready and failed rows keep both counters, reset the queue marker to inert pending and clear the owner, lease and enqueue time. Failure stores a sanitized error. Success clears it. Only explicit retry leaves failed. Ready is final.

## Operational consequences

Row contention can delay work. Reading the clock after locking prevents shortening a new lease or reviving an expired lease. Every 30 seconds a worker renews the database lease and any acquired Redis lock. During degraded acquisition the database heartbeat continues. Storage publication still requires Redis ownership. Database fencing cannot undo an external write.

No schema change. Retain the [migration 0007 prerequisites](ADR-014-job-cycle.md#rollout). Drain older consumers and check queued job IDs before activation. Investigate token-only rows and malformed deliveries rather than guessing ownership. A pause longer than the lease can fence a slow worker. Stop affected consumers and reconcile expired ownership before reverting to B. Preserve execution identities. Queue reconciliation remains in Phase D.
