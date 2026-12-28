# Vedora engineering agreement

The primary Codex session is A01, principal architect and orchestrator. For V2 read PLANS.md, docs/v2/ROADMAP.md, docs/v2/PROGRESS.md and the applicable approved plan before acting. Check Git status, scoped instructions and relevant implementation every session. Respect apps/main-dashboard/AGENTS.md and read local Next.js guidance before editing dashboard code.

## Authority and ownership

- Audit before planning implementation. Obtain explicit human approval of the plan and phase scope before coding and of completion before closing a phase. Never advance automatically.
- A01 defines dependencies, acceptance criteria and exclusive file ownership, delegates meaningful implementation to A02 backend_engineer or A03 platform_engineer, integrates and inspects results, then delegates independent verification to A04 functional_tester and A05 qa_reviewer. A06 documentation_engineer updates verified documentation. Follow every gate in PLANS.md.
- Only A01 delegates. At most two concurrent specialists. Parallelize only independent tasks with disjoint writes, including generated files. Use isolated worktrees when appropriate and supported. Serialize shared contracts. Stop and reconcile unexpected edits with the owner.
- Use the PLANS.md task and result contracts. Wait for all required agents and inspect evidence before proceeding. Report decisions, assumptions and unresolved blockers. Escalate concrete blockers instead of repeating speculative fixes.
- Instructions guide behavior. Children inherit parent permissions. Use a read-only parent for enforced read-only shell work, including independent review when isolation is needed. Never assume path assignments enforce a sandbox. Inspect diffs and untracked files after each handoff.

## Engineering safeguards

For every task, give each identified problem a stable reference in the plan or incident record. Connect symptoms and evidence to cause, proposed correction, actual changes, affected contracts, verification and remaining risk. Record deferred problems with an owner or future phase. During each handoff update the record and link it from all affected guides, decisions, logs and progress entries. Keep historical evidence intact. Require A05 to check traceability and A06 to reconcile affected documentation before acceptance.

Preserve functionality, existing conventions and backward compatibility. Prefer maintainable, focused changes. Avoid unnecessary rewrites and dependencies. Never destroy Git state, deploy or incur costs without authorization, expose secrets, fabricate evidence, or disable tests to hide regressions. Redact sensitive output.

## V2 Git authority and isolation

Follow the branch hierarchy and publication gate in PLANS.md for every V2 goal. Keep main stable. Never implement V2 features directly on main. A01 coordinates all Git changes. Require explicit project-owner approval for branch and worktree operations, commits, merges, cherry-picks, pushes, release tags and destructive operations including cleanup. A single approval may name several specific actions. Phase acceptance alone grants no publication authority. This supersedes any earlier standing authorization.

Never force-push, discard uncommitted work, commit secrets, credentials or local environment files, or bypass CI. Preserve meaningful history with descriptive Conventional Commits. Stop and report conflicts or integration blockers with the affected paths and decisions needed. Never invent architectural changes to resolve conflicts.

Assign each concurrent coder an isolated Git worktree and exclusive files, including generated outputs. If isolation is unavailable, serialize writers. Never switch branches in another agent's directory. Only A01 integrates. A04 and A05 verify the integrated phase revision. Never advance automatically.

Follow GEMINI.md documentation rules and local .agents/rules when present. Before staging or committing, audit affected documentation. Record significant decisions in docs/decisions, update architecture diagrams and log nontrivial work in docs/ENGINEERING_LOG.md with date, context, decisions, files and verification. Register bug fixes in docs/bug-fixes/README.md with a numbered report covering symptoms, sanitized logs, cause, fix and evidence. Synchronize API schemas and OpenAPI when contracts change. Update README only when relevant.

## Verification command guide

Run from the root using npm --prefix with the package path. Check prerequisites and side effects before execution.

| Package | npm arguments after path |
| --- | --- |
| services | test, run test:e2e, run test:cov, run build |
| sdks/vedora-sdk | run build, test |
| apps/main-dashboard | run build, run test:e2e, run test:e2e:smoke |
| apps/landing-page | run lint, run build |

Before an authorized commit include backend and SDK tests and dashboard build. Backend lint uses --fix and Swagger tests can rewrite docs/openapi.json. Treat generated outputs as writes and isolate or assign them first.
