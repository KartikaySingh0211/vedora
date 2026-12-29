# ADR-017 - Classify transcode failures at trusted boundaries

2026-12-29 - Goal 1.2 Phase A. Implemented for review. Scheduling remains inactive.

## Context and decision

A failed download previously collapsed distinct causes into a boolean. Human-readable text from a provider, process or signed callback may contain secrets and misleading retry hints. Matching message fragments would make execution policy depend on those strings. Retaining raw causes would also let untrusted details reach the job record.

The storage adapter translates selected SDK codes, exception names and HTTP statuses into StorageTransferError. Existing two-argument download callers still receive a boolean. The worker opts in with a third argument of true. A missing download key, access failure and temporary transport failure have distinct reasons. If a direct buffer write fails locally, success requires a successful configured R2 write. FFmpeg uses TranscodeFailure for explicit evidence. No compatible stream means unsupported media, invalid dimensions indicate invalid media and a missing executable indicates configuration failure. A nonzero probe exit by itself is ambiguous.

The [policy](../../services/src/modules/transcoder/retry-policy.ts) recognizes typed failures with allowlisted reasons. Other objects and strings produce the unknown summary. Worker diagnostics use fixed summaries and omit lock tokens. Signature verification authenticates a callback, but its optional message cannot select a retry. The existing [ownership guards](ADR-015-lease-ownership.md) and [recovery protocol](ADR-016-dispatch-recovery.md) still apply.

## Decision preview

| Reason or condition | Pure result |
| --- | --- |
| Lost ownership, database uncertainty or unconfirmed publication | Preserve the current execution for reconciliation |
| Timeout, connection reset, throttling, provider unavailable or expired lease | Preview one replacement if both counters permit it |
| Missing source, invalid or unsupported media, configuration, callback or unknown | Terminal |
| Invalid position, exhausted cycle or exhausted integer identity on a retry candidate | Terminal, with no random sample |

The caller supplies a sample in [0, 1]. An invalid sample raises RangeError. The initial position previews 15–30 seconds and the second previews 30–60 seconds, rounded to milliseconds. For example, 4/1 with a midpoint sample yields 5/2 after 22,500 ms. The function changes no state and never publishes. An eligible worker timeout still records failure today. Existing lease recovery can still advance an expired attempt.

## Operational consequences

Safe summaries sacrifice raw diagnostic detail. Investigate by video and attempt and keep sensitive input out of support logs. Ambiguous failures need review. Lost ownership and uncertain ready writes leave the processing copy available for recovery. No schema, status, HTTP field, scheduler or dead-letter table changes. Revert the policy and adapter changes together if needed, preserving the redaction and local-write safeguards. No data migration is required. See [BUG-022](../bug-fixes/BUG-022-transcode-failure-policy.md) and the [phase plan](../v2/plans/goal-1.2.md).
