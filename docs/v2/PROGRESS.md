# Vedora V2 progress

## 2026-12-28 - Stage 1 engineering setup

Owner approval covers backup, annotated V1 tag, integration and setup branches, CI trigger changes, setup publication and verification. Merge and migration require separate approval.

- Stable V1 and initial develop/v2 point to [6bd62d8](https://github.com/KartikaySingh0211/vedora/commit/6bd62d85656f9bf6a07a56f823a7ec3a50b29ab7). All four [baseline CI jobs](https://github.com/KartikaySingh0211/vedora/actions/runs/41328933270) passed.
- A01 verified a local backup of 26 uncommitted files and isolated chore/v2-engineering-setup in a separate worktree. Existing phase work stays outside this branch pending migration. The [roadmap](ROADMAP.md) tracks integrated work here. All 16 goals remain pending on this baseline.
- CI-01: main-only branch filters left intermediate changes unchecked. Extend push coverage to develop/v2, goal, phase and setup branches. Check pull requests targeting main, develop/v2, goals and phases. Preserve the existing four jobs. Direct task pushes remain excluded.
- Before integration verify the exact setup push SHA under the [publication gate](../../PLANS.md#publication-gate-for-every-accepted-phase). Record the run and job conclusions in the handoff. If checks fail, pause integration and investigate. No release merge is authorized.
