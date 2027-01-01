# ADR-022 — Durable upload and artifact evidence

> [ADR-024](ADR-024-artifact-publication.md) updates publication, callback eligibility and playback for new generations. [BUG-029](../bug-fixes/BUG-029-artifact-publication.md) records verified failure cases. Earlier decisions below retain their historical context.

2026-12-31 · [Goal 1.3 A](../v2/plans/goal-1.3.md) · Integrated in the goal branch. See [Phase A evidence](../v2/PROGRESS.md#goal-13-phase-a).

## Context

The current upload flow can lose provider identity on rollback (C01). Deleting a video can erase the only record of storage work still owed (C09). The [audit](../v2/plans/goal-1.3.md#finding-register) also identified shared output keys and playlist drift. Extending a database lock cannot reverse an external write. A workflow engine would still need durable identities and provider checks. Keeping the records in PostgreSQL allows the caller to commit evidence with its guarded mutation.

## Decision

[Migration 0009](../../services/drizzle/0009_upload_artifacts.sql) adds five empty tables. It leaves existing video and playlist records untouched. An absent receipt conveys no proof about historical uploads, object existence or counts. Use the following helpers inside short transactions and keep provider calls outside them.

- [Upload sessions](../../services/src/modules/videos/upload-session.store.ts) bind a video to an owner, request fingerprint, optional owner-scoped key digest, expected size and unique backend, bucket and object key. Store opaque provider identity privately. Never log or expose it. The owner and size must match an uploading video. A matching owner/key, fingerprint and size can identify a duplicate. An object collision alone cannot. On duplicate or conflict, the caller must roll back its unused candidate video and resolve the original by owner and key. Closed sessions retain uniqueness. No expiry policy runs here.
- The same store locks the video to verify playlist assignment. Only the first successful membership insert permits the caller to increment the count in that transaction. Deleting either parent removes the membership. Future deletion logic must capture it before cascade. No total changes automatically.
- [Artifact staging](../../services/src/modules/transcoder/artifact.store.ts) locks the matching video attempt and creates a fresh generation UUID for each execution. The proposed prefix is `videos/{video_id}/{generation_id}/`. Require `master.m3u8`, unique relative paths per generation, positive lengths and lowercase 64-digit SHA-256 hex values. Batches of 1,000 objects share the transaction. Abort the whole transaction on any error. The partial unique index allows at most one published generation per video. Only a later guarded writer may validate bytes and ownership, retire a prior generation and publish a pointer.
- A cleanup intent records a backend, bucket, key and due time. Only one unfinished intent per object is allowed. A completed intent permits another observation. No deletion is authorized by a claim. Future cleanup must check references, grace periods and provider results first. Sessions, generations and intents retain video identifiers after video deletion. Inventory rows still reference their generation. Restrict access to retained identifiers and storage metadata.

Upload and cleanup claims lock the row before sampling PostgreSQL time. An idle or expired open row at the supplied version can receive a 60-second lease and incremented version. Cleanup must also be due. Closing requires the matching live version and clears the lease. An unsuccessful claim returns null and a rejected close returns false. [BUG-027](../bug-fixes/BUG-027-claim-clock.md) explains the lock-wait regression.

## Compatibility and rollback

Phase A provided only stores and schema. [ADR-023](ADR-023-recoverable-uploads.md) connects upload and membership callers in Phase B and [BUG-028](../bug-fixes/BUG-028-recoverable-uploads.md) records the verification. No backfill, provider operation, feature activation or deployment is included. Apply 0009 before introducing callers. If a future consumer fails, pause those writes, retain the tables and reconcile open claims and inventory before retrying. Dropping the tables would destroy evidence.

The [CI gate](ADR-021-lifecycle-ci.md) now requires eight additional PostgreSQL-only cases. [Phase evidence](../v2/PROGRESS.md#goal-13-phase-a) distinguishes storage checks from the future process and provider tests.
