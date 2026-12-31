# BUG-023 - Retry evidence and generated migration parameters

2026-12-30 · A02 backend, A04 verification, A05 review, A06 documentation · PostgreSQL / transcoder · High · [Phase B integrated](../v2/PROGRESS.md#goal-12-phase-b). [BUG-024](BUG-024-retry-scheduling.md) covers runtime integration.

## Symptoms and evidence

[Goal 1.2](../v2/plans/goal-1.2.md) found no durable due time (R02), terminal history surviving retry (R04) or bounded evidence for malformed entries (R05, R07). During implementation **12B-Q1** surfaced in the generated `transcode_dead_letters_reason_check`. Its SQL contained `$1` through `$11`. Review caught this before deployment. No production error was observed.

## Cause and correction

Drizzle treated interpolated reason values as query parameters. A static migration has no caller supplying those bindings. A02 inlined only the fixed reason allowlist in [schema.ts](../../services/src/database/schema.ts) and synchronized migration 0008, its snapshot and journal. Keep runtime data parameterized. [ADR-018](../decisions/ADR-018-retry-storage.md) documents the checks, indexes, transaction helpers and rollback boundaries.

## Verification and prevention

A02 checked Drizzle metadata with `drizzle-kit check`, reproduced the migration from 0007 and found no subsequent schema drift. Check generated DDL for placeholders on each allowlist change. A04 ran `npm.cmd --prefix services run test:e2e -- --runInBand --runTestsByPath test/job-lifecycle.e2e-spec.ts` with disposable PostgreSQL and Redis. All 29 cases passed. Six new cases cover fresh and populated migration, unchanged old rows, rejected invalid states, concurrent and duplicate operations, privacy, deletion and rollback of a guarded transition after an evidence insert fails. See the [engineering log](../ENGINEERING_LOG.md#goal-12-phase-b). Runtime handling and purge remain deferred to C and D.
