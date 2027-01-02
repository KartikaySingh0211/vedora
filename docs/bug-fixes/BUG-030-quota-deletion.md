# BUG-030 — Concurrent retry and deletion could overbook quota or lose evidence

2027-01-02 · A01–A06 · Video, playlist and artifact storage · High · Resolved locally for Phase D, acceptance pending

## 1. Symptoms and sanitized evidence

The [audit](../v2/plans/goal-1.3.md#finding-register) identified races by code inspection. No production incident or object loss was measured. Two requests could spend one reservation. Deleting a failed member could leave an inflated total. Removing a video could strand provider objects. These are the guarded service responses after correction.

```text
400 Storage quota exceeded for retry
409 Playlist ownership changed
409 Playlist membership requires review
409 Playlist total requires review
409 Storage ownership requires review
```

## 2. Root cause

Initialization serialized new reservations but retry could add active bytes outside that decision. Playlist updates depended on mutable status and stale reads. Removing the video detached the storage references needed for recovery. These problems shared a transaction boundary. The database needed to decide which mutation won and keep the evidence for that decision.

## 3. Implementation details

| Finding | Cause and correction | Regression evidence |
| --- | --- | --- |
| C07 | Retry reactivated an uncharged failure outside the initialization quota decision. `video.service.ts` and `upload-session.store.ts` share owner locking and admission before attempt change and terminal resolution. | Concurrent requests for the final 170 bytes admit one. Exact capacity succeeds. A one-byte excess preserves the failure and open letter. Foreign ownership stays hidden. |
| C08 | A prior read and status heuristic could skip failed members or decrement twice. Video and playlist services order locks, guard the winning removal and consume explicit proof. Preserve unresolved links for review. | Two deletes count once. Completion cannot resurrect a deleted video. Playlist removal detaches linked videos. Upgrade from 0011 preserves historical totals and reports ambiguity. |
| C09 | A row deletion alone left no durable disposal request. `artifact.store.ts` snapshots exact inventory before cascade. `schema.ts` and migration 0012 with snapshot and journal preserve unresolved references separately. | Promotion and deletion serialize. Staged and published paths survive in intents. Late replay is fenced. A deferred failure rolls back evidence, cascades and counters together. |
| 13D-P1 | A replacement string interpreted SQL end-anchor text as a substitution and repeated store blocks during editing. A02 removed the duplicate blocks before verification. | Production compilation, scoped lint and integrated review passed. |
| 13D-P2 | A pending object conflict could mask another video's claim. Return the conflicting identity and abort deletion. | Collision rolls back. Same-video reuse and completed history are preserved. |
| 13D-API | The controller advertised synchronous purge and omitted retry capacity and conflict outcomes. A02 corrected annotations. A04 regenerated [OpenAPI](../openapi.json). | Targeted tests and inspection covered completion, retry and deletion with unchanged response shapes. |
| 13D-Q1 · Minor, open | Retry and playlist deletion acquire the shared lock without the upload wrapper's local timeout. A stalled holder may extend request latency. | A05 identified this by inspection. A01 owns a separate timeout and retryable error policy review. No latency bound was tested. |

## 4. Verification and scope

A04 ran `npm --prefix services test -- --runInBand` with 392 passes in 26 suites. The targeted video, playlist and Swagger selection passed 42 tests. With disposable PostgreSQL and Redis, `npm --prefix services run test:e2e -- --runInBand --runTestsByPath test/job-lifecycle.e2e-spec.ts` passed 92 cases without skips, including eight D cases. A03 checked rejection of 28 invalid report fixtures. A01 verified the integrated report. SDK build and 13 tests, backend and dashboard builds and landing lint and build passed. Test-inclusive TypeScript retained ten A-T1 diagnostics in the live transcoder and Swagger specs. Schema lint retained six formatting diagnostics. Neither comparison introduced a new diagnostic.

See [ADR-025](../decisions/ADR-025-quota-deletion.md) for rollback and [progress](../v2/PROGRESS.md#goal-13-phase-d) for handoffs. The [operator review](../v2/transcode-dlq-runbook.md#review-playlist-and-deletion-evidence) never rewrites historical totals. Physical cleanup and uncertain provider outcomes remain open under C09 in Phase E.
