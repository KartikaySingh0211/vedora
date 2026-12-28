# BUG-018 — Unconfirmed transcode dispatch and interrupted handoffs

## Bug metadata

2026-12-28 · Vedora engineering team · Backend / Transcoder · Critical · Phase A targeted verification passed, human acceptance pending

## Symptoms and error evidence

Code review at `6bd62d8` identified possible false 202 responses, wrong source metadata and stranded jobs. No production incident or production log is asserted. RedisService.rpush resolves zero on disconnect or command failure, so a rejection-only test missed the failure. The new diagnostic strings are shown below with a placeholder ID.

    Queue delivery unconfirmed for video <id>. Attempting to restore pending state.
    Dispatch compensation failed for video <id>. Reconciliation required.

## Root causes and corrections

The [finding register](../v2/plans/goal-1.1.md#finding-register) tracks this work across phases. Paths below are in [the transcoder module](../../services/src/modules/transcoder/).

| Finding | Failure mechanism | Phase A correction and verification |
| --- | --- | --- |
| F01, F08 | A resolved zero looked successful. Shutdown could remove the only processing copy. | `transcoder.service.ts` checks positive integer results at all six publication sites. The decoupling suite exercises disconnect, zero, rejection and success, including push-before-removal ordering. |
| F02 | The route invented metadata, ignored the reservation outcome and could reserve pending terminal records or replace old active dispatches. | `transcoder.controller.ts` delegates to owner-scoped stored metadata. Conditional SQL guards owner, uploaded/pending state, source and attempt. SQL bindings, concurrent reservation loss, eligible and ineligible rows and HTTP responses are tested. |
| F06, F07 (partial) | Advancing the attempt before Redis delivery could leave processing/enqueued outside stale scans. A stale read could displace a renewed worker. | Recovery reserves uploaded/enqueued with the new ID and clears the expired lease under a conditional write. Tests cover failed pushes, superseded entries, retained live leases and same-attempt shutdown replay even at attempt three. |
| A-Q1 | Route UUID casing could split Redis identities and miss a duplicate. | Publish and compare the database UUID. A mixed-case regression verifies a single push. |
| A-Q2 | A failed database compensation could obscure a failed push with HTTP 500. | Isolate compensation errors, log without exposing raw exceptions and return 503. A double failure test inspects the guarded update and result. |

## Verification

Run from the repository root.

    npm.cmd --prefix services test -- --runInBand --no-cache --silent --runTestsByPath src/modules/videos/video.service.spec.ts src/modules/transcoder/transcoder-decoupling.spec.ts src/modules/transcoder/transcoder.controller.spec.ts

A04 reported exit 0, 116/116 tests in three suites. A05 closed both major findings on re-review. HTTP tests stub authentication. No connected Redis or live PostgreSQL concurrency result is claimed. See [progress](../v2/PROGRESS.md) for final regression and acceptance.

## Prevention and safeguards

The first full backend run passed 294/295 tests. A-T2 exposed a fixture mismatch in `transcoder-phase1-regression.spec.ts` at the original line 472. The test expected max-retried-video to reach failed at attempt three, while the database stub returned a different video at attempt one. A04 supplied matching persisted records for both recovery cases, retained the original assertions, asserted the terminal attempt number and added a separate mismatched legacy message test. A mismatched higher attempt must cause no update, publication or removal. Adding that spec to the command above passed 136/136 tests across four suites, exit 0. No production change was needed for A-T2.

Follow [ADR-013](../decisions/ADR-013-transcode-dispatch.md) and [the response contract](../api-docs/README.md#manual-dispatch-outcomes). Treat 503 as uncertain delivery. Review the database marker and both Redis lists before replay. A-Q3 tracks linear duplicate lookup cost. F03–F07 retain later work on identity, concurrent upload, ownership and recovery. A-T1 records baseline test typing issues.
