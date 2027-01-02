# Vedora Architecture & System Design Document

This document provides the canonical architectural specification, security threat models, data flows, and infrastructure blueprints for the **Vedora Video Infrastructure Platform** (100% Open-Source).

---

## 1. High-Level System Architecture

Vedora is structured as a decoupled monorepo separating customer-facing interfaces, authenticated dashboard workflows, and high-performance backend media ingestion APIs.

```mermaid
graph TD
    ClientBrowser[Client Web Browser] -->|Port 3000| LandingApp[apps/landing-page Next.js]
    ClientBrowser -->|Port 3001| DashboardApp[apps/main-dashboard Next.js]
    
    DashboardApp -->|Clerk Bearer Auth / REST| BackendAPI[services NestJS API Port 8080]
    DevClient[Third-Party Developer Server] -->|x-api-key: VDR_...| BackendAPI
    
    subgraph Backend Services Architecture
        BackendAPI --> DualAuth[Dual-Authentication Guard]
        DualAuth -->|User JWT| ClerkAuth[Clerk Backend SDK]
        DualAuth -->|VDR API Key| KeyService[ApiKeyService]
        
        KeyService --> Level1LRU[Level 1: Local In-Memory LRU]
        KeyService --> Level2Redis[Level 2: Redis 7 Distributed Cache]
        KeyService --> Level3DB[Level 3: Neon PostgreSQL + Argon2id]
        
        BackendAPI --> PlaylistService[PlaylistService + Advisory Lock]
        PlaylistService --> Level3DB
        
        ActivityWorker[Scheduled Flush Worker 5m] -->|Atomic Batch UPDATE| Level3DB
        BackendAPI --> ActivityBuffer[Debounced Redis Buffer 60s]
        ActivityBuffer -.-> ActivityWorker
    end
    
    subgraph Storage Ingestion Pipeline
        DashboardApp -->|1. POST /api/v1/videos/init| BackendAPI
        BackendAPI -->|Generate Presigned Multipart URLs| StorageService[StorageService (S3 Client)]
        StorageService -->|S3 Multipart Upload Parts| CloudflareR2[Cloudflare R2 Bucket]
        BackendAPI -->|Return Presigned URLs| DashboardApp
        DashboardApp -->|2. Direct Multipart Chunk Streaming| CloudflareR2
        DashboardApp -->|3. POST /api/v1/videos/complete| BackendAPI
    end
```

---

## 2. Authentication & Credential Architecture

### 2.1 Dual-Authentication Guard

Vedora serves two distinct consumer types:
1. **Human Operators**: Accessing `apps/main-dashboard` via Clerk user sessions (JWT Bearer tokens).
2. **Automated Backend Pipelines**: Machine-to-machine integrations using Vedora API Keys (`VDR_<32hex>_<secret>`).

```mermaid
sequenceDiagram
    autonumber
    actor Client
    participant Guard as DualAuthGuard
    participant KeyService as ApiKeyService
    participant Clerk as Clerk SDK
    participant Controller as Protected Controller

    Client->>Guard: Request with Headers
    alt Header contains 'x-api-key' OR 'Bearer VDR_...'
        Guard->>KeyService: verifyApiKey(plaintextKey)
        alt Key Valid & Not Revoked
            KeyService-->>Guard: { userId, keyId, uuid }
            Guard->>Controller: req.user = { id: userId }, authType = 'api_key'
        else Key Invalid or Revoked
            KeyService-->>Guard: null
            Guard-->>Client: 401 Unauthorized ('Invalid or revoked API key')
        end
    else Header contains 'Authorization: Bearer <clerk_jwt>'
        Guard->>Clerk: verifyToken(token, { secretKey })
        alt Token Valid
            Clerk-->>Guard: payload (sub = userId)
            Guard->>Controller: req.user = { id: payload.sub }, authType = 'clerk'
        else Token Expired or Invalid
            Clerk-->>Guard: Error
            Guard-->>Client: 401 Unauthorized ('Invalid or expired authentication token')
        end
    else No valid headers
        Guard-->>Client: 401 Unauthorized ('Missing authentication credentials')
    end
```

### 2.2 API Key Cryptographic Specification

Newly issued keys strictly follow the format:
```text
VDR_<32-character-hex-key-id>_<base64url-secret>
```

- **Prefix**: `VDR_` identifies the key provider.
- **Key ID**: 16 bytes of cryptographically secure pseudorandom randomness (`crypto.randomBytes(16).toString('hex')`). This yields 32 hex characters (128 bits).
  - *Database Mapping*: The 32 hex characters directly map to standard RFC 4122 UUID:
    ```typescript
    keyId.slice(0,8) + '-' + keyId.slice(8,12) + '-' + keyId.slice(12,16) + '-' + keyId.slice(16,20) + '-' + keyId.slice(20)
    ```
    This allows PostgreSQL to perform an indexed primary-key lookup (`WHERE id = :uuid`) in $O(1)$ time without scanning tables.
- **Secret**: 32 bytes of secure random bytes encoded as URL-safe Base64 (43 characters).
- **Plaintext Lifecycle**: Generated once, returned only in the initial creation response, and never persisted.
- **Database Hashing**: Stored as an **Argon2id** hash (`m=65536, t=3, p=1`) in the `api_key.value` column.
- **Cache Digest Indexing**: Plaintext keys are **never** used as Redis keys or stored in Redis values. Instead, an **HMAC-SHA256** digest is computed using a server-side secret (`API_KEY_DIGEST_SECRET`):
  $$\text{Digest} = \text{HMAC-SHA256}(\text{key}, \text{API\_KEY\_DIGEST\_SECRET})$$
  The digest is stored in the cache record. A cache hit requires:
  $$\text{DerivedDigest}(\text{IncomingKey}) == \text{CachedDigest}$$

---

## 3. Multi-Tier Caching & Invalidation Architecture

To provide single-digit millisecond latency while protecting the Neon PostgreSQL database from connection and compute saturation, API key validation is structured in three strictly ordered layers:

```mermaid
flowchart TD
    Start[Incoming API Request] --> Parse[Format Validation / Fast Regex]
    Parse -->|Invalid Format| Reject[401 Unauthorized - O(1) Rejection]
    
    Parse -->|Valid Format| Derive[Compute HMAC-SHA256 Digest]
    Derive --> L1{Level 1: Local In-Memory LRU?}
    
    L1 -->|Hit & Not Revoked & Digest Match| Authenticate[200 Authenticated]
    L1 -->|Hit & Revoked| RejectRevoked[401 Unauthorized - Cached Revoked]
    
    L1 -->|Miss| L2{Level 2: Redis Distributed Cache?}
    L2 -->|Hit & Digest Match| RehydrateL1[Rehydrate Level 1 LRU Cache] --> Authenticate
    L2 -->|Hit & Revoked| CacheL1Revoked[Cache Revoked in L1] --> RejectRevoked
    
    L2 -->|Miss / Redis Down| L3{Level 3: Neon PostgreSQL Primary Key Lookup}
    L3 -->|Not Found| Reject
    L3 -->|Found & revoked_at NOT NULL| CacheRevokedAll[Cache Revoked in L1 & L2] --> RejectRevoked
    L3 -->|Found & Active| VerifyArgon2{Verify Plaintext vs Argon2id Hash}
    
    VerifyArgon2 -->|Hash Mismatch| Reject
    VerifyArgon2 -->|Hash Valid| PopulateAll[Populate L1 & L2 with HMAC Digest] --> Authenticate
```

### Cache Invalidation Protocol
When an API key is revoked or regenerated:
1. Level 1 LRU cache key `v1:<keyId>` is deleted.
2. Level 2 Redis cache key `vedora:api_key:v1:<keyId>` is deleted.
3. PostgreSQL is updated: `UPDATE api_key SET revoked_at = NOW() WHERE id = :uuid AND user_id = :userId`.
4. LRU and Redis are invalidated a second time post-commit to eliminate any concurrent read race condition.

### 3.1 Cache Eviction & Anti-Rehydration Sequence

```mermaid
sequenceDiagram
    autonumber
    actor Admin as User / Dashboard Admin
    participant KeyService as ApiKeyService
    participant Cache as ApiKeyCacheService (L1 LRU & L2 Redis)
    participant DB as Neon PostgreSQL (L3)

    Admin->>KeyService: POST /api/v1/api-keys/:id/revoke
    KeyService->>DB: Verify key ownership (SELECT WHERE id = :id AND user_id = :userId)
    DB-->>KeyService: Key Record Found (revoked_at IS NULL)

    Note over KeyService,Cache: Step 1: Pre-Invalidation (Prevent Concurrent Cache Reads)
    KeyService->>Cache: invalidateAll(hexKeyId)
    Cache->>Cache: LRU.delete("v1:<hexKeyId>")
    Cache->>Cache: Redis.del("vedora:api_key:v1:<hexKeyId>")

    Note over KeyService,DB: Step 2: Database State Transition
    KeyService->>DB: UPDATE api_key SET revoked_at = NOW() WHERE id = :uuid

    Note over KeyService,Cache: Step 3: Post-Commit Invalidation (Eliminate Race Rehydration)
    KeyService->>Cache: invalidateAll(hexKeyId)
    Cache->>Cache: LRU.delete("v1:<hexKeyId>")
    Cache->>Cache: Redis.del("vedora:api_key:v1:<hexKeyId>")

    KeyService-->>Admin: 200 OK { success: true, id: uuid }
```

---

## 4. Debounced Last-Used Activity Tracking

Writing to PostgreSQL on every authenticated API request would rapidly exhaust database connection pools and write IOPS. Vedora implements an asynchronous debounced buffering pattern:

```mermaid
sequenceDiagram
    autonumber
    participant Client
    participant API as ApiKeyService
    participant Redis as Redis Service
    participant Scheduler as Scheduled Activity Worker (5m)
    participant DB as Neon PostgreSQL

    Client->>API: Authenticated API Call
    API->>Redis: SET vedora:api_key:last_used_lock:v1:<keyId> '1' EX 60 NX
    alt Lock Acquired (First request in 60s window)
        Redis-->>API: OK (Lock Acquired)
        API->>Redis: HSET vedora:api_key:last_used:v1 <uuid> <ISO_Timestamp>
    else Lock Not Acquired (Within 60s debounce window)
        Redis-->>API: NULL (Debounced - Skip write)
    end
    API-->>Client: Process & Return API Response

    Note over Scheduler: Every 5 Minutes (@Cron)
    Scheduler->>Redis: SET vedora:api_key:flush_lock '1' EX 120 NX
    Scheduler->>Redis: HGETALL vedora:api_key:last_used:v1
    Redis-->>Scheduler: { uuid_1: ts_1, uuid_2: ts_2, ... }
    
    Scheduler->>DB: BEGIN TRANSACTION
    loop For Each UUID
        Scheduler->>DB: UPDATE api_key SET last_used_at = ts WHERE id = uuid AND revoked_at IS NULL
    end
    Scheduler->>DB: COMMIT TRANSACTION
    
    alt Commit Succeeded
        Scheduler->>Redis: HDEL vedora:api_key:last_used:v1 [uuid_1, uuid_2, ...]
    else Commit Failed
        Note over Scheduler: Leave entries in Redis; retry on next cycle
    end
    Scheduler->>Redis: DEL vedora:api_key:flush_lock
```

### Self-Healing Redis Fallback
If Redis is down or unreachable:
1. `RedisService` marks `isConnected = false` and suppresses unhandled exceptions.
2. Activity tracking falls back to an in-memory debounced map (`memoryActivity`).
3. During scheduled flushes, in-memory activity is merged and committed to PostgreSQL.
4. Authentication seamlessly falls back to Level 3 PostgreSQL lookups without failing client requests.

---

## 5. Playlist Quota & Concurrency Controls

### 5.1 Quota Specification
- Default quota: **10 playlists per user**.
- Enforcement layer: **Server-side database transaction**. Client-side UI disables the button as a UX convenience, but server rejects unauthorized attempts.

### 5.2 Concurrency Race-Condition Prevention
To prevent two simultaneous requests from creating 11 playlists:

```mermaid
sequenceDiagram
    autonumber
    actor UserClient1 as Request 1 (Client A)
    actor UserClient2 as Request 2 (Client B)
    participant Service as PlaylistService
    participant DB as Neon PostgreSQL

    par Simultaneous Requests from Same User (Current Count = 9)
        UserClient1->>Service: POST /api/v1/playlists
        Service->>DB: BEGIN TRANSACTION (Tx 1)
        Service->>DB: SELECT pg_advisory_xact_lock(hashtext('vedora_playlist_quota_' || userId))
        Note over DB: Tx 1 acquires Advisory Lock for User
    and
        UserClient2->>Service: POST /api/v1/playlists
        Service->>DB: BEGIN TRANSACTION (Tx 2)
        Service->>DB: SELECT pg_advisory_xact_lock(hashtext('vedora_playlist_quota_' || userId))
        Note over DB: Tx 2 BLOCKS waiting for Tx 1 lock release
    end

    Service->>DB: (Tx 1) SELECT COUNT(*) FROM playlist WHERE user_id = userId
    DB-->>Service: (Tx 1) Count = 9 (Quota OK)
    Service->>DB: (Tx 1) INSERT INTO playlist ...
    Service->>DB: (Tx 1) COMMIT
    Note over DB: Tx 1 commits; Advisory Lock released to Tx 2

    Service->>DB: (Tx 2) SELECT COUNT(*) FROM playlist WHERE user_id = userId
    DB-->>Service: (Tx 2) Count = 10 (Quota Exceeded!)
    Service-->>UserClient2: 400 Bad Request ('Playlist quota exceeded')
```

---

## 6. Video Ingestion, Cloudflare R2 & Adaptive Transcoding Architecture

```mermaid
sequenceDiagram
    autonumber
    actor Browser as User Browser (apps/main-dashboard)
    participant Queue as Background Upload Queue (Sidebar)
    participant API as Vedora Backend API (/api/v1)
    participant R2 as Cloudflare R2 (S3-Compatible Endpoint)
    participant DB as PostgreSQL
    participant Worker as Transcoder Worker (FFmpeg)
    participant Origin as Private artifact origin

    Browser->>Browser: User selects video file & quality ceiling (e.g. 720p)
    Browser->>Queue: Enqueue upload & redirect user to /my-videos
    Queue->>API: POST /videos/init with optional Idempotency-Key
    API->>DB: Lock owner quota and check fingerprint
    alt New intent
        API->>DB: Commit video, target and reservation
        API->>R2: Create once with unique key
        API->>DB: Bind ID under live version
    else Exact replay with open bound session
        DB-->>API: Existing video and provider target
    end
    Note over API,DB: Conflict returns 409. Unknown creation returns 503 and stops here.
    API-->>Queue: Video and refreshed part URLs
    loop Each 5 MiB part or final remainder
        Queue->>R2: PUT bytes
        R2-->>Queue: ETag
    end
    Queue->>API: POST /videos/complete with IDs, key, duration and ordered tags
    API->>DB: Check ownership, exact identity and receipt
    alt Matching closed receipt
        API-->>Queue: 200 current video
    else Valid open upload
        API->>R2: Preflight parts before first binding
        API->>DB: Commit completion digest and claim
        API->>R2: Verify existing object or complete and verify
        API->>DB: Commit uploaded, membership, pending dispatch and fenced closure
        API->>API: Start dispatch after commit
        API-->>Queue: 200 uploaded
    end
    Note over API,Worker: Only a new committed intent starts dispatch
    Worker->>Worker: Dequeue transcode job & probe media metadata
    Worker->>Worker: Expand quality ceiling to Adaptive Ladder (No-Upscaling)
    Worker->>Worker: Transcode H.264/AAC variants & generate master.m3u8
    Worker->>DB: Stage generation, origin and inventory
    Worker->>Origin: Create and read back segments, variants, then master
    Worker->>DB: Publish verified generation and ready pointer under guard
    Browser->>API: GET master and relative child resources
    API->>DB: Match published pointer and inventory per request
    API->>Origin: Read pinned bytes and verify digest
    API-->>Browser: Verified HLS asset or range
```
[ADR-023](decisions/ADR-023-recoverable-uploads.md) and [BUG-028](bug-fixes/BUG-028-recoverable-uploads.md) describe reconciliation. For local uploads the API replaces R2 with session-bound PUTs, immutable files, sealed assembly and verified atomic promotion. New local keys use `raw/local/<uuid>.mp4`. Raw readers resolve the persisted backend and bucket. A bound remote preview may redirect to its configured HTTPS origin. [API recovery instructions](api-docs/README.md#recovering-an-upload) cover ambiguous responses.


### 6.1 Atomic Storage Quota Enforcement

`VideoService.initVideo` serializes each owner's quota decision under a PostgreSQL advisory transaction lock. The default cap is 500 GiB (`MAX_USER_STORAGE_CAP_BYTES`). Both example amounts include raw bytes and the rendition estimate. A replay with the same key and inputs reuses its reservation.

```mermaid
sequenceDiagram
    autonumber
    actor ClientA as Upload Stream A (5 GiB)
    actor ClientB as Upload Stream B (8 GiB)
    participant VideoService as VideoService
    participant DB as Neon PostgreSQL (Transaction)

    Note over ClientA,ClientB: Current user storage usage: 495 GiB / 500 GiB Cap

    par Concurrent Upload Initialization Requests
        ClientA->>VideoService: POST /api/v1/videos/init (5 GiB)
        VideoService->>DB: BEGIN TRANSACTION (Tx A)
        VideoService->>DB: SELECT pg_advisory_xact_lock(hashtext('vedora_storage_quota_' || userId))
        Note over DB: Tx A acquires exclusive user advisory lock
    and
        ClientB->>VideoService: POST /api/v1/videos/init (8 GiB)
        VideoService->>DB: BEGIN TRANSACTION (Tx B)
        VideoService->>DB: SELECT pg_advisory_xact_lock(hashtext('vedora_storage_quota_' || userId))
        Note over DB: Tx B BLOCKS waiting for Tx A to commit/rollback
    end

    VideoService->>DB: (Tx A) Compute active usage with reserved rendition estimates
    DB-->>VideoService: (Tx A) Current usage = 495 GiB
    Note over VideoService: Tx A: 495 GiB + 5 GiB = 500 GiB <= 500 GiB (Approved)
    VideoService->>DB: (Tx A) Insert uploading video and claimed session
    VideoService->>DB: (Tx A) COMMIT
    Note over DB: Lock released before external creation

    VideoService->>DB: (Tx B) Recompute active usage including the committed reservation
    DB-->>VideoService: (Tx B) Current usage = 500 GiB (includes Tx A reservation)
    Note over VideoService: Tx B: 500 GiB + 8 GiB = 508 GiB > 500 GiB (Quota Exceeded!)
    VideoService->>DB: (Tx B) ROLLBACK
    VideoService-->>ClientB: 400 Storage quota exceeded
```

### Telemetry Calculation Engine
To prevent division-by-zero, negative intervals, or `NaN`/`Infinity` artifacts:
$$\text{ElapsedSeconds} = \max\left(0.1, \frac{\text{Date.now}() - \text{StartTime}}{1000}\right)$$
$$\text{LoadedBytes} = \text{TotalBytes} \times \left(\frac{\text{Percent}}{100}\right)$$
$$\text{SpeedBytesPerSec} = \frac{\text{LoadedBytes}}{\text{ElapsedSeconds}}$$
$$\text{RemainingSeconds} = \left\lceil \frac{\text{TotalBytes} - \text{LoadedBytes}}{\text{SpeedBytesPerSec}} \right\rceil$$

If progress is $100\%$, the UI transitions immediately to `"Finalizing multipart upload..."` until the provider returns confirmation.

### 6.2 Cloudflare R2 Storage Hierarchy: Raw Ingestion vs. HLS Delivery

[ADR-024](decisions/ADR-024-artifact-publication.md) separates new generation delivery from raw ingestion and legacy public masters. [BUG-029](bug-fixes/BUG-029-artifact-publication.md) covers races and integrity checks. A fresh generation UUID isolates each execution, even when the attempt is reused. Local artifacts use hashed filenames in a separate directory. The logical R2 layout is shown below.

```text
raw-bucket/raw/r2/<uuid>.mp4
private-artifact-bucket/
└── videos/
    └── <videoId>/<generationId>/
        ├── master.m3u8                 # RFC 8216 multivariant master playlist
        ├── 1080p/                      # 1080p FHD rendition folder
        │   ├── index.m3u8              # 1080p variant media playlist
        │   ├── segment_000.ts          # Uniform 4-second MPEG-TS chunks
        │   └── segment_001.ts
        ├── 720p/                       # 720p HD rendition folder
        │   ├── index.m3u8              # 720p variant media playlist
        │   ├── segment_000.ts
        │   └── segment_001.ts
        ├── 480p/                       # 480p SD rendition folder
        │   ├── index.m3u8
        │   └── segment_000.ts
        └── 360p/                       # 360p mobile rendition folder
            ├── index.m3u8
            └── segment_000.ts
```

- **Live Demonstration Screencasts**:
  - 🎥 **[Application Walkthrough Video](assets/demo/main-walkthrough.mp4)**: Demonstrates the upload process from user drag-and-drop to background queue telemetry and adaptive HLS playback.
  - 🎥 **[Cloudflare R2 Storage Walkthrough Video](assets/demo/R2.mp4)**: Inspects the real Cloudflare R2 bucket objects, showing original uploaded files under `raw/` and generated HLS ladders under `videos/<videoId>/`.

---

## 7. Queue Delivery Guarantees & Crash Recovery

Vedora uses a resilient Redis-backed queue without heavy third-party dependencies:

### 7.1 Delivery Semantics & Durability Hardening
- **Delivery model**. Workers atomically move a payload from `vedora:transcode:queue` to `vedora:transcode:processing` with RPOPLPUSH. PostgreSQL and Redis commit separately. Recovery targets at-least-once delivery and duplicates remain possible. See [ADR-013](decisions/ADR-013-transcode-dispatch.md) and [BUG-018](bug-fixes/BUG-018-transcode-dispatch.md).
- **Manual dispatch**. The API loads the owned record and reserves uploaded/pending rows under owner, source and attempt guards. A positive integer RPUSH or a main-queue match on stored video UUID, job ID and attempt confirms delivery. A processing-only copy can be stranded. [HTTP 503](api-docs/README.md#manual-dispatch-outcomes) means the outcome is uncertain.
- **Redis Queue Durability**: Redis instances are configured with `--maxmemory-policy noeviction` (preventing silent drop of transcode queue items under memory pressure) and `--appendonly yes` (AOF persistence alongside periodic RDB snapshots).
- **Dispatch intent**. The enqueued marker holds a stable job ID and timestamp. Initial publication failure attempts to restore pending only for the matching reservation. Ordinary pending work without a deadline is scanned after ten seconds. After fifteen minutes by default, the stale reservation scan checks valid main-queue deliveries, including the exact attempt and stable ID. It pages through 50 rows at a time. A processing copy alone cannot suppress replay. See [ADR-016](decisions/ADR-016-dispatch-recovery.md) and [BUG-021](bug-fixes/BUG-021-dispatch-recovery.md).
- **Handoffs**. Shutdown pushes before removing the processing entry. If this fails, a sweeper can replay the matching uploaded/enqueued copy at the same attempt once the lock is absent. With scheduling disabled, recovery advances eligible expired attempts into uploaded/enqueued so a failed replacement push remains discoverable. Infrastructure errors retain processing entries for reconciliation.
- **Heartbeat and ownership**. A 30-second heartbeat extends the 60-second database lease and any acquired 600-second Redis lock. Database renewal continues during degraded acquisition. Uploads require Redis ownership. Renewal, shutdown release and terminal worker writes require the current token, attempt, both processing states and a live lease. [ADR-015](decisions/ADR-015-lease-ownership.md) and [BUG-020](bug-fixes/BUG-020-lease-ownership.md) cover expiry and cleanup.
- **Execution identity**. The active job ID becomes a private worker token during processing. PostgreSQL `attempt` identifies a dispatch attempt. Each execution of that attempt gets separate scratch space and a fresh generation at staging. `cycle_attempt` counts the initial execution plus up to two automatic recoveries. Manual retry of a failed video advances identity and resets only the cycle to one. For example, after 3/3 the next manual cycle runs 4/1, 5/2 and 6/3. Redelivery and graceful handoff preserve both. The webhook echoes the dispatch identity. [ADR-014](decisions/ADR-014-job-cycle.md) covers cutover and integer exhaustion.
- **Completion and remaining limits**. Provider I/O runs between short transactions. A lost response requires replay of the bound evidence. [Signed callbacks](api-docs/WEBHOOKS_AND_EVENTS.md) require the expected result and an ownerless, leaseless processing attempt or an expired lease. A waiting callback rechecks the cleanup guard after acquiring the row lock. Legacy eligibility ends on a new claim.
- **Graceful Shutdown & Child Process Await**: On `SIGTERM`/`SIGINT`, workers stop polling, issue `SIGTERM` to active FFmpeg child processes, await graceful termination (10s), escalate to `SIGKILL` if necessary, purge local scratch directories, and only then safely release Redis locks.

#### Transcode failure decisions

```mermaid
flowchart TD
    A[Worker failure or expired lease] --> B{Guard wins?}
    B -->|No| C[Preserve state for recovery]
    B -->|Yes| D{Retryable with budget and source?}
    D -->|Yes| E[Commit new attempt and deadline]
    E --> F[Due scan or manual dispatch]
    F --> G{Due reservation wins?}
    G -->|Yes| H[Clear deadline and commit before Redis push]
    G -->|No| I[No publication]
    D -->|No| J[Commit failure and unique terminal record]
    K[Eligible signed failure] --> J
    J --> L[Owner retry reserves and resolves atomically]
```

This diagram shows the enabled path. With the default setting, the worker retains existing failure and expiry behavior. Paused deadlines remain protected. Owner retry checks the source before resolving evidence in both modes. See [ADR-019](decisions/ADR-019-retry-scheduling.md) and [BUG-024](bug-fixes/BUG-024-retry-scheduling.md) for admission, reconnects and rollback. [ADR-017](decisions/ADR-017-transcode-failure-policy.md) and [BUG-022](bug-fixes/BUG-022-transcode-failure-policy.md) explain the original classification.

### Goal 1.3 A — Durable evidence

[ADR-022](decisions/ADR-022-durable-evidence.md) defines five additive tables in migration 0009. Migration 0010 adds completion evidence and a legacy marker. Phase B writes upload sessions and membership. Phase C publishes generations. Phase D adds deletion reviews in migration 0012.

```mermaid
flowchart LR
    V[Video] -->|Matching owner and size| U[Upload session]
    V -->|Matching attempt| G[Artifact generations]
    G -->|Generation foreign key| O[Inventory objects]
    V -->|Delete cascades| M[Counted membership]
    P[Playlist] -->|Delete cascades| M
    K[Backend, bucket and key] -->|One open intent| C[Cleanup intents]
```

The session, generation and intent retain video identity after deletion. Upload completion now commits membership and its playlist increment under the session fence. The publisher guards promotion by execution identity. Deletion snapshots inventory before cascading membership removal. [BUG-027](bug-fixes/BUG-027-claim-clock.md) explains the database clock rule.

### Goal 1.3 D — Reservation and deletion boundaries

[ADR-025](decisions/ADR-025-quota-deletion.md) explains the common owner lock and [BUG-030](bug-fixes/BUG-030-quota-deletion.md) covers races and rollback. Completion increments only for new proof. Playlist deletion locks linked videos in ID order before detaching them. The following database work runs in one transaction per request.

```mermaid
flowchart TD
    A[Owner quota lock] --> B[Lock existing video when needed]
    B --> C{Operation}
    C -->|Initialization or failed retry| D[Check active bytes plus reservation]
    D -->|Fits| E[Reserve and resolve matching retry evidence if applicable]
    D -->|Over cap| F[Reject without changing evidence]
    C -->|Video deletion| G[Read membership and snapshot storage inventory]
    G --> H[Write exact intents and flag uncertain references for review]
    H --> I[Delete owned row with RETURNING]
    I --> J[Decrement only confirmed membership]
    J --> K[Commit or roll back on conflict]
```

Deletion releases active capacity at commit. The database transaction never calls the storage provider. Physical cleanup awaits Phase E.

**Lifecycle verification**. [ADR-021](decisions/ADR-021-lifecycle-ci.md) isolates the test path from deployed queues. [BUG-026](bug-fixes/BUG-026-lifecycle-ci.md) ties R08 to the report assertions. A passing job supplies verification evidence. [Activation](v2/transcode-dlq-runbook.md#rollout-checks) requires separate approval.

```mermaid
flowchart LR
    A[Phase push or pull request] --> B[Lifecycle job]
    B --> C[Serial Jest suite]
    P[Disposable PostgreSQL 16] --> C
    R[Disposable Redis 7] --> C
    C --> D{Complete report with zero skips?}
    D -->|No| E[Block integration]
    D -->|Yes| F[Check all five jobs for the candidate]
```

**Retry storage and operator controls**. Migration 0008 must precede application rollout. [ADR-020](decisions/ADR-020-dlq-operations.md) covers the enabled path below. Both switches default off. The [operator runbook](v2/transcode-dlq-runbook.md) covers review and rollback. [BUG-025](bug-fixes/BUG-025-dlq-operations.md) records the failed acknowledgment and redaction checks.

```mermaid
flowchart LR
    V["videos"] -->|nullable retry_at| I["Partial due index"]
    V -->|delete cascades| L["transcode_dead_letters"]
    T["Caller transaction"] -->|record or resolve| L
    P["Malformed processing copy"] --> T
    T -->|deduplicate by digest, source and reason| Q["transcode_quarantine"]
    Q -->|after commit| A["Remove one processing copy"]
    A -->|unconfirmed| R["Reconcile remaining copies"]
    T -->|quarantine write fails| R
    W["Worker retention tick with both switches"] -->|resolved older than 720 hours| L
    W -->|older than 168 hours| Q
```

See [ADR-018](decisions/ADR-018-retry-storage.md) for deployment and rollback and [BUG-023](bug-fixes/BUG-023-retry-storage.md) for migration evidence.


### 7.2 Visual Proof: Worker Transcoding Execution

Terminal evidence from live background worker processing illustrates the Redis-backed transcoding lifecycle in action: Redis job claiming, FFprobe metadata extraction, dynamic H.264 profile/level calculation conforming to ITU-T Annex A, multi-rendition segment encoding, and database completion callbacks:

![Vedora Background Transcoding Logs](assets/screenshots/transcoding-logs.png)
*Figure 7.1: Live terminal logs of the Vedora background worker processing jobs dequeued from Redis, performing media probing, HLS variant segment encoding, and database state updates.*

### 7.3 Headless Worker Process Decoupling Topology

```mermaid
flowchart TD
    subgraph Ingestion ["HTTP Ingestion Layer (APP_ROLE=api)"]
        API[NestJS HTTP API Container]
        APIDB[(PostgreSQL Videos Table)]
        APIQueue[(Redis Transcode Queue)]
        API -->|1. Complete Upload| APIDB
        API -->|2. Atomic Enqueue Marker\n(enqueue_state='enqueued')| APIDB
        API -->|3. Publish current attempt| APIQueue
        APIQueue -.->|Positive integer confirms delivery| API
        API -.->|Unconfirmed push, guarded return to pending| APIDB
    end

    subgraph Execution ["Transcoding Engine Layer (APP_ROLE=worker)"]
        Worker[NestJS Headless Worker Container]
        FFmpegProc[FFmpeg Child Process]
        ScratchDir[Local Scratch Disk /tmp]
        R2Storage[Private R2 or shared local origin]

        Worker -->|4. Atomic RPOPLPUSH| APIQueue
        Worker -->|5. Claim current attempt and load stored media fields| APIDB
        Worker -->|6. Spawn FFmpeg & Track PID| FFmpegProc
        FFmpegProc -->|7. Write HLS Chunks| ScratchDir
        Worker -->|8. Stage generation inventory| APIDB
        Worker -->|9. Write and verify segments then playlists| R2Storage
        Worker -->|10. Fenced Ready Transition\n(status='ready')| APIDB
    end
```

### 7.3 Redis Worker Crash Recovery & Database Fencing Sequence

```mermaid
sequenceDiagram
    autonumber
    participant Queue as Redis (vedora:transcode:queue)
    participant Processing as Redis (vedora:transcode:processing)
    participant Lock as Redis (transcode:lock:<videoId>)
    participant Worker as Transcoder Worker (Attempt 1)
    participant Sweeper as Scheduled Sweeper (recoverStuckJobs)
    participant DB as Neon PostgreSQL (Authoritative Source of Truth)

    Note over Queue,Worker: Phase 1: Atomic Job Claiming & Database Fencing
    Worker->>Queue: RPOPLPUSH vedora:transcode:queue -> vedora:transcode:processing
    Queue-->>Worker: Return Job Payload (jobId: vdr_job_vid_1, attempt: 1)
    Worker->>Lock: SETNX transcode:lock:<videoId> (TTL: 600s, Token: UUID)
    Worker->>DB: Claim uploaded/enqueued 1 with matching dispatch ID and no lease

    DB-->>Worker: Stored source, resolutions and duration on successful claim
    Note over Worker: Phase 2: Worker Crash / GC Pause Incident
    Worker->>Worker: FFmpeg child process begins transcode...
    Note over Worker: Worker 1 crashes or network partition occurs!
    Note over Processing: Job payload remains safely in processing queue
    Note over Lock: Lock TTL expires after 600s without heartbeat renewal

    Note over Sweeper,DB: Phase 3: Automated Stuck-Job Reconciliation & Fencing Protection
    Sweeper->>DB: Scan processing rows with lease at or before database time
    Sweeper->>Lock: GET transcode:lock:<videoId>
    Lock-->>Sweeper: null (Expired!)

    alt Cycle below three and identity available
        Sweeper->>DB: Reserve 2/2 only if processing owner, 1/1 and expiry still match
        alt Reservation won
            Sweeper->>Queue: RPUSH attempt 2 with stable ID
            alt Positive queue length
                Note over Queue: Attempt 2 available for claim
            else Unconfirmed
                Note over DB: Reservation remains eligible for stale dispatch reconciliation
                Sweeper->>Queue: After threshold, check exact delivery in main queue
                alt Missing delivery
                    Sweeper->>DB: Verify dispatch, lease eligibility, age and row version
                    opt Reservation still current
                        Sweeper->>Queue: Replay attempt 2 without incrementing counters
                    end
                end
            end
        else Lost reservation
            Note over Sweeper: Skip replacement publication
        end
    else Cycle exhausted or no identity available
        Sweeper->>DB: Fail only the same processing owner, attempt and exhausted cycle with expired lease
    end

    Note over Worker,DB: Phase 4: Stale Worker Revives (Zombie Fencing Test)
    Worker->>Worker: Worker 1 finishes stale FFmpeg execution
    Worker->>DB: Request ready for processing attempt 1 with original token and live lease
    Note over Worker,DB: Changed state, owner, attempt or expired lease prevents the write
```

---

## 8. Dual Database Driver Selection Architecture

To enable zero-cloud local developer workflows alongside production serverless deployments, `DatabaseModule` dynamically selects the database driver based on the connection target:

1. **Neon Serverless Driver (`@neondatabase/serverless`)**:
   - Activated when `DATABASE_URL` contains `neon.tech` or `USE_NEON=true`.
   - Uses WebSockets over HTTPS (`neonConfig.webSocketConstructor = ws`).
   - Ideal for serverless scale-to-zero Neon PostgreSQL instances.
2. **Standard Node-Postgres Driver (`pg.Pool`)**:
   - Activated when connecting to standard PostgreSQL instances (such as Docker Compose container `vedora-postgres` on `localhost:5432`).
   - Uses persistent TCP connection pools via `drizzle-orm/node-postgres`.
   - Guarantees seamless local execution without requiring internet access or Neon credentials.
