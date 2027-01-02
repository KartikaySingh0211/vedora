# ADR-021 - Require lifecycle evidence in CI

2026-12-31 · [Goal 1.2 E](../v2/plans/goal-1.2.md) · [Integrated](../v2/PROGRESS.md#goal-12-completion). [BUG-026](../bug-fixes/BUG-026-lifecycle-ci.md) tracks R08.

## Context

An ordinary backend build can pass without exercising PostgreSQL row locks, Redis handoffs or the interaction between retry scheduling and owner replay. The integration suite skips cases when endpoints are absent. Requiring developers to provision services for every unit test would couple unrelated work to disposable infrastructure. Shared test services could expose other queues to destructive fixture cleanup.

## Decision

Add an independent [workflow job](../../.github/workflows/ci.yml) for the [lifecycle suite](../../services/test/job-lifecycle.e2e-spec.ts). Keep the four existing jobs and branch filters. Run Node 20 on Ubuntu with health-checked PostgreSQL 16 and Redis 7 containers bound to loopback. Limit the job to 15 minutes and read-only repository content. The job supplies temporary test endpoints only to Jest and needs no deployment credentials.

Run the suite serially. In the next step, validate the Jest JSON report from runner temporary storage. The initial gate required 60 passed cases. [Goal 1.3 A](ADR-022-durable-evidence.md) raised it to 68. Phase B raised it to 76. Phase C raised it to 84. Phase D requires one complete suite, 92 passes, 41 in the Redis group, nine in its Goal 1.2 Phase E subgroup and eight distinct cases each in Goal 1.3 A, [B](../bug-fixes/BUG-028-recoverable-uploads.md), [C](../bug-fixes/BUG-029-artifact-publication.md) and [D](../bug-fixes/BUG-030-quota-deletion.md) outside Redis. Reject interruptions, skips, TODOs, runtime errors, failed cases and inconsistent counts. A successful test command alone cannot establish coverage. Changes to suite names or coverage require a corresponding review of the workflow assertions.

## Consequences

The separate job adds container setup and database migrations to CI. A failed service startup or incomplete report blocks integration. Diagnose the failing step and repeat checks against the corrected revision. Keep both runtime switches disabled until separate rollout approval. The [operator runbook](../v2/transcode-dlq-runbook.md) covers readiness, monitoring and rollback. No production schedule, schema, endpoint or queue contract changed.
