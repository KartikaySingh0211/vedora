# Vedora V2 execution protocol

## Start a goal

Ask A01 to audit a specified goal and prepare a plan only. Read current progress, repository state, applicable ADRs, engineering logs, tests and implementation. Cite concrete paths and distinguish observed behavior from documentation. Identify gaps, compare alternatives and trade-offs, then divide the goal into manageable phases. Use docs/v2/plans/README.md. Present the plan for human approval and stop.

## Execute one explicitly approved phase

1. Read the approved plan and verify the human authorization covers this specific phase.
2. Inspect current Git state, implementation and scoped instructions. Reconfirm the plan if material assumptions changed.
3. Record dependencies, ownership, interfaces, generated outputs and acceptance criteria.
4. Assign implementation to the relevant specialist coders using the contract below.
5. Run independent assignments in parallel only within the two-thread limit. Wait and inspect all results.
6. A01 integrates, reviews the complete diff and reconciles contracts.
7. Delegate independent functional testing to A04. Require evidence for every criterion.
8. Delegate independent read-only review to A05. Require explicit severity and coverage assessment.
9. Return defects to the owning coder. Resolve missing prerequisites or escalate blockers.
10. Repeat affected checks and both independent gates after corrections. Require both PASS before documentation.
11. Delegate verified documentation updates to A06. Inspect changes against a finding-by-finding record of evidence, cause, decision, changed files, compatibility, tests, rollback and deferred work. Synchronize affected API, architecture, incident, decision and user guides. Check cross-links and record any unverified claims as open.
12. Run final regression verification through A04. On failure return to the appropriate owner and repeat verification and documentation review.
13. Update progress and roadmap with evidence and pending acceptance. Preserve unresolved items.
14. Report scope, decisions, assumptions, files, commands, results, gaps, risks and blockers to the human.
15. Stop for explicit human acceptance. Request explicit Git authorization under the publication gate below. Await separate direction for the next phase or goal.

## Branch hierarchy and integration

Before V2 baseline creation, inspect local and remote branches, tags, working trees and exact-SHA CI. Preserve the verified V1 commit with an approved annotated `v1.0.0` tag if absent. Never move an existing tag. Create `develop/v2` at that same commit after approval. Keep setup changes separate from feature work.

| Branch | Start point and purpose | Integration |
| --- | --- | --- |
| `main` | Stable, verified releases | Accept only a fully verified V2 release with explicit owner approval |
| `develop/v2` | Verified V1 baseline, then V2 integration | Regular release merge into main |
| `feat/v2-{goal-id}-{description}` | Latest verified develop/v2 | After every phase is verified and accepted, regular non-fast-forward merge into develop/v2 to retain the goal milestone |
| `phase/v2-{phase-id}-{description}` | Latest verified corresponding goal tip | Squash merge into that goal after all gates and owner approval |
| `task/v2-{task-id}-{description}` | Optional independent work from the phase base | Approved regular merge for a coherent branch or cherry-pick selected reviewed commits into the phase |

Use descriptive lowercase slugs. Record each base SHA, branch, worktree path, agent, exclusive paths and dependencies before implementation. Run implementation, integration, testing, QA, documentation and regression in the phase lifecycle. For parallel coders use separate task worktrees from the same recorded phase base. Keep common contracts serialized and generated outputs separate. If unsupported, run one writer at a time. A01 verifies each worktree and integrates approved results. Never change another agent's checkout. Retest the combined phase after integration or any change to the reviewed revision.

## Publication gate for every accepted phase

1. Record acceptance separately from authorization for each Git operation. Require explicit owner approval covering the exact actions, source, destination and scope, including corrective commits and pushes. Never infer authorization from a successful check. Never force-push or destroy uncommitted work.
2. Verify the intended branch and remote, current base, local gates, documentation, backend and SDK tests, dashboard build and landing-page lint/build. Stage only approved files. Inspect the staged diff and run `git diff --cached --check`. Exclude credentials, local environment files, secrets and unrelated outputs. Use descriptive Conventional Commits with goal and phase IDs.
3. With approval commit and push the phase branch. Verify GitHub Actions for the exact SHA, ref and event. Check backend, SDK, dashboard, landing page and any additional required jobs. Ensure trigger coverage before relying on a branch or PR. Missing, skipped, cancelled or failed required checks block integration. Never target main to trigger intermediate V2 checks.
4. Inspect failure logs, document the cause, return corrections to their owners and repeat functional, QA, documentation and regression gates. Recheck the new SHA after authorized publication. Stop on conflicts, unexpected divergence or missing authority. Report affected files and options without speculative resolution.
5. Require successful gates and explicit owner approval before each merge. Apply the table above. Verify the target has not changed since review. Revalidate the integrated result, publish only as authorized and confirm CI on the resulting target SHA before advancing. Record commit links, run URLs, job outcomes, source and target SHAs and acceptance. Stop for separate next-phase direction.
6. After successful integration and explicit cleanup approval, remove clean temporary worktrees and delete completed local and remote task, phase and goal branches. Verify no unique work remains. For squash or cherry-pick compare content and recorded integration evidence because ancestry alone is insufficient. Preserve main, develop/v2 and release tags. If safe deletion is refused, stop and report.

## Assignment contract

Every assignment must state task ID, major goal ID, phase ID, agent, objective, architectural context, allowed read and write paths, dependencies, constraints, measurable acceptance criteria, deliverables and verification requirements. Use SETUP for non-goal validation. No implicit expansion of ownership.

## Result contract

Return task ID, PASS / FAIL / BLOCKED, work performed, files inspected or modified, commands executed, verification evidence, outstanding issues and recommended next action. State what was skipped and why. FAIL means a demonstrated defect or unmet criterion. BLOCKED means required evidence or authority is unavailable. Neither permits advancing. A01 must inspect reports and independently check scope before accepting them.
