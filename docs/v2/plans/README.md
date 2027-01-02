# Execution plans

After auditing a goal, create goal-X.Y.md here and link it below. Follow the root PLANS.md workflow. Preserve approval history when revising scope.

## Plan template

- Goal ID, objective, revision, status and exclusions
- Current behavior with code, tests, ADRs and evidence
- Gaps, constraints, alternatives, trade-offs and proposed decision
- For each phase, give ID, outcome, dependencies, owners, exact paths, contracts, acceptance criteria, verification commands, risks and rollback
- Human plan approval, authorized phase, revision and date
- Results, outstanding issues, human completion acceptance and date
- Branch hierarchy from local PLANS.md, base and integrated SHAs, worktree ownership, explicit Git approvals, merge method and cleanup evidence
- Published commit, GitHub Actions run URL, per-job conclusions, failure corrections and final verification status per local publication gate

## Plan index

- [1.1 · Reliable job lifecycle and state management](goal-1.1.md) — v1 complete, integrated at 1b569bf
- [1.2 · Retry strategies and dead-letter queue](goal-1.2.md) — [complete](../PROGRESS.md#goal-12-completion)
- [1.3 · Crash recovery, idempotency and data consistency](goal-1.3.md) — revision 1 approved, [Phase A integrated](../PROGRESS.md#goal-13-phase-a), [Phase B integrated](../PROGRESS.md#goal-13-phase-b), [Phase C integrated](../PROGRESS.md#goal-13-phase-c), [Phase D under verification](../PROGRESS.md#goal-13-phase-d)
