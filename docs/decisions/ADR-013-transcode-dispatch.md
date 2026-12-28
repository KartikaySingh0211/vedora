# ADR-013 — Confirm transcode publication before acknowledging delivery

## Status

2026-12-28 · Accepted design for Goal 1.1 Phase A. Implementation acceptance is tracked [separately](../v2/PROGRESS.md).

## Context

[ADR-012](ADR-012-worker-process-decoupling.md) separates ingestion and processing. PostgreSQL can reserve delivery while Redis fails to publish. [BUG-018](../bug-fixes/BUG-018-transcode-dispatch.md) documents why a marker or resolved promise alone cannot justify a successful manual response.

## Decision

Retain the videos table and Redis lists. Reserve owned uploaded/pending work conditionally. Use stored metadata and the canonical video ID. Require a positive integer RPUSH result or an exact current main-queue match for manual 202. A processing copy alone may represent a failed shutdown handoff. Preserve recoverable intent and return 503 when publication cannot be confirmed. See [architecture](../ARCHITECTURE_AND_SYSTEM_DESIGN.md#71-delivery-semantics--durability-hardening) and [API outcomes](../api-docs/README.md#manual-dispatch-outcomes).

## Alternatives and consequences

Changing the shared Redis adapter would alter unrelated callers. A dedicated job table and transactional outbox would improve publication history but require migration, relay operations and cutover. Phase A keeps the change local and accepts duplicate delivery risk and linear duplicate lookup cost. No exactly-once guarantee follows from separate writes. [A-Q3 and F03–F07](../v2/plans/goal-1.1.md#finding-register) track outstanding performance and lifecycle work.

For rollback pause manual dispatch, inspect pending and enqueued rows against the main and processing lists, and reconcile uncertain deliveries before restoring the previous application. No schema rollback is needed.
