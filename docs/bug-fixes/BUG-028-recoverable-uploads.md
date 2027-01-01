# BUG-028 — Duplicate reservations and unverifiable upload completion

2027-01-01 · A01–A06 · Videos, storage, SDK and CI · High · [Integrated in the goal branch](../v2/PROGRESS.md#goal-13-phase-b)

[Finding register](../v2/plans/goal-1.3.md#finding-register) · [ADR-023 and rollback](../decisions/ADR-023-recoverable-uploads.md) · [Client recovery](../api-docs/README.md#recovering-an-upload) · [Gate history](../v2/PROGRESS.md#goal-13-phase-b)

## 1. Symptoms and error log

The audit found paths to create two reservations after a missing response, acknowledge a conflicting completion or serve unrelated bytes after a partial write. These were code findings and controlled reproductions. No production loss was measured. Selected sanitized diagnostics from the isolated runs follow.

```text
13B-I1   Connection is closed.
13B-R2   Expected value: not "x-amz-checksum-crc32"
13B-Q1a  expected 413 "Payload Too Large", got 500 "Internal Server Error"
13B-T3   Transcoding job error for video phase3-vid-001: Storage provider unavailable
```

## 2. Root cause and implementation

Paths below start at services/src unless prefixed with a slash.

| Finding | Evidence and cause | Correction and verification |
| --- | --- | --- |
| C01 | Creation ran under the quota transaction with no durable provider ID. Repeating a lost call could charge twice. | modules/videos/video.service.ts, upload-session.store.ts and video.controller.ts commit owner-scoped intent before creation. SDK client, types, generated dist and main.ts carry the optional header. Concurrent, conflicting, deleted, unkeyed and unknown-create tests verify one reservation for an identical key and no invented ID. |
| C02 | State alone could acknowledge a mismatched request. Storage success could outlive DB rollback. | database/schema.ts, /services/drizzle/0010_upload_completion.sql and metadata, completion DTO, service and session store freeze preflighted evidence. Reclaimable claims and conditional closure protect membership, count and dispatch. PostgreSQL tests inject rollback and race claims. |
| C03 | Shared registry and timestamp inference allowed missing chunks. Early deletion lost recovery inputs. The SDK could fabricate an ETag. | infra/storage/{multipart,local-multipart,r2-multipart,storage.service,storage.controller}.ts enforce immutable local bytes and provider-specific verification. /sdks/vedora-sdk/src/uploader.ts rejects absent tags. utils/all-exceptions.filter.ts masks upload queries and provider diagnostics. Tests cover mismatches, disk failure, late PUT, corrupt output and uncertain provider replies. |
| 13B-R2 | The default SDK presigner attached the CRC32 of an empty body to a future PUT. Actual dummy signing reproduced both checksum query parameters. | A dedicated part signer uses WHEN_REQUIRED. The offline regression verifies neither checksum parameter is bound. Normal transfer settings remain intact. |
| 13B-Q1 / Q1a | A 2,048-part local inventory measured 191,406 bytes before its wrapper, above Express's 100 KiB default. Oversized init surfaced as 500. Parser errors could echo fragments. | main.ts and modules/videos/upload-completion-json.ts preserve rawBody, bound init at 100 KiB and completion at 2 MiB and sanitize 400/413. HTTP tests cover 10,000 parts, malformed input and overflow. |
| 13B-Q2 | Prefix routing missed legacy R2 sessions and allowed disk shadows or reads from a newly configured bucket. | infra/storage/raw-origin.ts, storage service and controller use exact persisted origin. Tests exercise legacy shadows, aliases, drift and preview routing. Review lookup plans before scaling under A01. |
| 13B-OAS | Duplicate header metadata made the optional key appear mandatory. The bucket schema was empty and examples used obsolete mock tags. | Explicit header extraction, typed query and corrected storage/video DTO examples regenerate /docs/openapi.json. Controller and Swagger checks confirm one optional header. |
| 13B-I1 / T3 | All 41 Redis cases lost the disposable process. Separately, the synthetic transcoder fixture returned video evidence for a session lookup. | Restart the isolated service and require the full report. modules/transcoder/transcoder-live-e2e.spec.ts returns an empty session lookup only for its unbound fixtures. Media assertions remain intact. |

## 3. Verification and prevention

A04 ran `npm --prefix services test -- --runInBand` and targeted specs, with 377 passing backend cases including 47 targeted. `npm --prefix services run test:e2e -- --runInBand --runTestsByPath test/job-lifecycle.e2e-spec.ts` passed 76 with disposable PostgreSQL and Redis. The extracted workflow checker verified all groups. A03 rejected 14 negative reports. `npm --prefix sdks/vedora-sdk test` passed 13. Builds, lint scope and known diagnostics are in the gate history. A05 passed the corrected revision. No external R2 transfers, production migration or deployment were attempted. Retain the exact completion body securely and follow ADR-023 for unresolved identities.
