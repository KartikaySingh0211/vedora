# BUG-022 - Ambiguous transcode failures and unsafe diagnostics

2026-12-29 - Backend / Transcoder and storage - High - Phase A focused verification passed, acceptance pending

## Evidence

Code review and synthetic tests identified failure paths. No production incident was observed. Examples of the bounded diagnostic output are shown below.

```text
Storage download failed
Unknown execution failure [redacted]
external failure
```

## Problems, causes, fixes and verification

| ID | Failure mode | Correction and evidence |
| --- | --- | --- |
| R01 | Download failures lost their cause. Probe messages could be mistaken for reliable evidence. A rejected ready update could lead to a second attempt to write failed. | [Storage](../../services/src/infra/storage/storage.service.ts) and [media](../../services/src/modules/transcoder/ffmpeg.service.ts) translate structured evidence. [Worker](../../services/src/modules/transcoder/transcoder.service.ts) preserves uncertain ready writes and lost ownership. Tests cover boolean compatibility, opt-in errors, corrupt metadata, misleading text and no extra write. |
| R07 | Logging ownership values and forwarding provider or callback text exposed unnecessary detail. | Fixed summaries replace untrusted worker and callback messages. Tests inject private markers, inspect logs and terminal writes and check signed callback responses. |
| 12A-Q1 | A failed local direct write could report success even with no configured remote sink. | A02 rejects the sole failed write. A04 verifies a typed failure and verifies that a successful simulated R2 write still permits success. A05 confirmed coverage. |
| 12A-T1 | Initial focused run passed 177/179. Two expectations required raw callback text or a failure update after the ready write lost authority. | A04 checked the fixed callback summary and rejected ready transition with no third write. The lifecycle fixture verifies strict download mode. Added the local write regression. Final focused run passed 180/180. |

[Policy tests](../../services/src/modules/transcoder/retry-policy.spec.ts) cover retry windows, exhaustion, invalid samples and inputs. [Worker tests](../../services/src/modules/transcoder/transcoder.service.spec.ts) check that transient failure does not schedule a replacement. A04 passed 230/230 transcoder cases, overlapping the focused suites. Provider tests use doubles.

## Limits and rollback

Only the classification and diagnostic portions of R01 and R07 are implemented. Automatic scheduling and dead-letter operations remain future work. Fixed summaries cannot classify arbitrary process output. Follow [ADR-017](../decisions/ADR-017-transcode-failure-policy.md) for rollback and the [finding register](../v2/plans/goal-1.2.md#evidence-and-finding-register) for remaining work.
