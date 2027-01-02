# BUG-029 — A delayed transcode could overwrite published playback

2027-01-02 · A01–A06 · Transcoder, storage and playback · Critical · [Resolved and integrated](../v2/PROGRESS.md#goal-13-phase-c)

## 1. Symptoms and sanitized evidence

The [audit](../v2/plans/goal-1.3.md#finding-register) found shared HLS paths, callback checks limited to attempt and key, and raw fallback for missing manifests. These were code findings. During verification a waiting callback changed a processing row after cleanup committed. Three real-media paths failed on the worker's own master playlist. Selected test diagnostics follow.

```text
Invalid HLS inventory
Expected substring: "Database fencing prevented commit"
Received message:   "Execution ownership lost"
Expected: 404
Received: 503
error TS2345: Argument of type 'any[]' is not assignable to parameter of type 'never'.
```

## 2. Cause and correction

| Finding | Cause and affected contract | Implemented change and evidence |
| --- | --- | --- |
| C04 | Lease checks could precede late writes to shared keys. Variant upload could precede its segments. | The worker, FFmpeg service, artifact store and inventory validator use isolated scratch space, persisted generation inventory, dependency order and guarded promotion. A delayed write on the same attempt cannot replace the published generation. |
| C05 | A valid signature and matching suffix could describe the wrong output. | Migration 0011, webhook DTO and service bind the expected ID and receipt to stored results. Lost-response replay succeeds only for matching completed evidence. Conflicts, changed inventory and live ownership block promotion. |
| C06 | Direct staging access and flat-file fallback could expose partial or unrelated bytes. | Storage, origin helper, configuration templates and player settings route new HLS through the published inventory. Local and simulated R2 tests walk the whole nested graph and reject missing, corrupt and unpublished assets. |
| 13C-Q1 | A single PostgreSQL UPDATE evaluated the cleanup check before waiting for the video lock. Legacy completion and retry-disabled failure both mutated the row. | Lock the row first and repeat the full guard in a second statement in the same transaction. The test waits for the actual blocked callback before committing cleanup and checks the unchanged row for both outcomes. |
| 13C-Q2 | The strict parser rejected the generator's descriptive comment before staging. | Allow safe descriptive comments while rejecting URI-bearing directives. Check the actual master builder and run real FFmpeg regressions. |
| 13C-Q3 | A legacy failure could supply another video's master. | Reject conflicting explicit paths for either outcome. Only legacy failures may omit the key or send an empty string. The migration test covers the unchanged row. A05 checked 16 DTO combinations. |
| 13C-T1 | The 0008 upgrade snapshot lacked two additive 0011 video fields. Initial integration passed 83/84. | Preserve all previous fields and assert both new values, including the cutover marker. |
| 13C-T2/T3 | Initial targeted run passed 267/274. Stale diagnostics, a queued mock for the removed fallback query and an untyped race history obscured results. | Match ownership loss at the final write, retain effect assertions, require no fallback lookup, and type the history tuples. Shared fixtures model staging and publication. |
| 13C-OAS | Adding HLS error responses removed the default success entry and the path parameter was missing. | Explicit path, optional Range, response codes and webhook conditions are in [OpenAPI](../openapi.json). Swagger regeneration and independent checks passed. |

## 3. Verification and prevention

A04 ran `npm --prefix services test -- --runInBand` and `npm --prefix services run test:e2e -- --runInBand --runTestsByPath test/job-lifecycle.e2e-spec.ts` with disposable PostgreSQL and Redis. All 389 backend tests, including the 275 targeted cases, and 84 lifecycle cases passed. The CI assertion requires eight distinct C cases. A05 approved the corrected revision through Q4. [Progress](../v2/PROGRESS.md#goal-13-phase-c) records the remaining gates.

Follow [ADR-024](../decisions/ADR-024-artifact-publication.md#deployment-and-rollback) before changing writers. Live provider isolation and CDN behavior require operator verification. Preserve failed or displaced generations for Phase E. Phase F owns deterministic process kills. No deployment or deletion was exercised.
