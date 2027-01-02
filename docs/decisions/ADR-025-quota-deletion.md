# ADR-025 — Serialize reservations and retain evidence when a video is deleted

2027-01-02 · [Goal 1.3 D](../v2/plans/goal-1.3.md) · Implemented on the phase branch, acceptance pending

## Decision and alternatives

A failed video stops consuming active quota. Counting failures indefinitely would change the quota contract. Checking a retry before its transaction would let initialization spend the same capacity. Instead, [VideoService](../../services/src/modules/videos/video.service.ts) uses the same transaction advisory lock for the owner and the same byte comparison for both admissions. Sum raw and estimated output bytes for uploading, uploaded, processing and ready videos. Admit equality. Retry verifies the locked failed record, source and next attempt before reserving its stored bytes and resolving the matching dead letter in one commit. Capacity denial leaves both unchanged even when automatic scheduling is paused.

Acquire the owner lock, then affected video rows, then the playlist when needed. Completion increments only on newly recorded membership and checks playlist ownership. Playlist deletion locks the owner's linked videos in ID order before foreign keys detach them. A video can fail after an increment. Status alone cannot establish whether it counted, and clamping a negative result would hide corruption. Only a winning owner-scoped `DELETE RETURNING` with matching proof can decrement a positive owner total. Roll back on contradictory proof, invalid totals or conflicting object ownership.

## Evidence boundary

Provider calls inside the transaction could stall unrelated uploads and cannot roll back with PostgreSQL. [captureDeletion](../../services/src/modules/transcoder/artifact.store.ts) records all inventoried generation paths and a raw object only when the session matches video, owner, key, bucket and size with safe references. It preserves the upload session, including multipart identity. A set-based insert avoids one bind parameter per object. Only one pending intent may exist per backend, bucket and key. Same-video repeats reuse it. A different video triggers rollback even if its insert committed during the wait. Completed history survives.

Missing membership for a linked non-uploading video or uncertain raw or master mapping goes to `video_deletion_reviews` before removal. Its reason flags survive video and playlist deletion. Only restricted key and bucket characters are copied, so a signed URL can leave a reason with no reference. No backend is guessed. Protect these internal records like the source inventory. A pending intent alone cannot authorize disposal. Phase E must verify ownership, active references, in-flight writes and provider outcomes before making cleanup decisions. Local scratch policy belongs to Goal 1.4.

## Deployment and rollback

1. Quiesce old writers. Apply [0012](../../services/drizzle/0012_video_deletion_reviews.sql) after 0011 before admitting Phase D code. Verify the new table, reason constraint and partial owner/playlist index. No existing total is rewritten.
2. Run the [read-only review](../v2/transcode-dlq-runbook.md#review-playlist-and-deletion-evidence) before and after cutover. Require [lifecycle coverage](ADR-021-lifecycle-ci.md). Observe lock waits for large playlists and owners. Retry and playlist deletion depend on database timeouts, unlike the five-second upload transaction lock timeout. A01 owns the follow-up policy in [BUG-030](../bug-fixes/BUG-030-quota-deletion.md).
3. On anomalies pause initialization, retry, completion and deletion. Preserve sessions, intents, reviews and generation records. Reconcile counts and pending operations before reverting code. Keep affected writes paused if reverting would bypass the guards. Leave the additive schema in place. A rollback cannot restore a deleted row or establish historical membership.
