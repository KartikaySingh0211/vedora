# Vedora — Swagger / OpenAPI 3.0 API Documentation

Welcome to the comprehensive API documentation for the **Vedora Video Infrastructure Platform**.

Vedora exposes an enterprise RESTful API served under `/api/v1`, fully documented and testable in interactive Swagger UI.

---

## 📚 Documentation Guides & References

| Document | Description |
| :--- | :--- |
| 📘 **[Swagger UI & OpenAPI Setup Guide](docs/api-docs/SWAGGER_GUIDE.md)** | Swagger configuration (`main.ts`), interactive UI guide, decorator standards, and automated CI test pipeline. |
| 📋 **[Schemas & Data Models Reference](docs/api-docs/SCHEMAS_AND_MODELS.md)** | Complete dictionary of all 24 DTOs, request bodies, response models, validation constraints, and examples. |
| 🔐 **[Authentication & Authorization Guide](docs/api-docs/AUTHENTICATION.md)** | DualAuthGuard internals, Clerk JWTs, Argon2id API key hashing, multi-tier caching (LRU + Redis), and code samples. |
| ⚡ **[Webhooks & Events Reference](WEBHOOKS_AND_EVENTS.md)** | Transcoder HMAC-SHA256 signatures, idempotency, and local simulation instructions. |
| 🌐 **[Raw OpenAPI 3.0 Specification](docs/openapi.json)** | Statically exported, version-controlled OpenAPI JSON schema (109 KB). |

---

## 🚀 Quick Reference

| Resource | Value |
| :--- | :--- |
| **Swagger UI URL** | `http://localhost:8080/api/docs` |
| **API Base URL** | `http://localhost:8080/api/v1` |
| **Raw OpenAPI Spec** | [`docs/openapi.json`](docs/openapi.json) (OpenAPI 3.0) |
| **Default Server Port** | `8080` (configured via `PORT` in `services/.env`) |
| **API Versioning** | URI-based: `/api/v1/<controller>` |
| **Architecture** | NestJS 11, TypeScript, Drizzle ORM, Neon PostgreSQL, Redis 7 (Custom RPOPLPUSH Queue) |

---

## 🔐 Authentication & Authorization Guide

Vedora implements a dual-layer authentication guard ([`DualAuthGuard`](services/src/guards/dual-auth.guard.ts)) supporting browser session JWTs and server-to-server API keys.

### 1. Clerk Bearer Token (`bearer`)
- **Use Case**: Used by frontend applications (`apps/main-dashboard`).
- **Header**: `Authorization: Bearer <clerk_session_jwt>`
- **Swagger Authorization**:
  1. Open `http://localhost:8080/api/docs`.
  2. Click the green **Authorize 🔓** button at the top right.
  3. Under **bearer (http, Bearer)**, paste your active Clerk session token.
  4. Click **Authorize**.

### 2. Vedora API Key (`x-api-key`)
- **Use Case**: Used by SDKs ([`@vedora/sdk`](sdks/vedora-sdk)), backend integrations, and CI/CD pipelines.
- **Header**: `x-api-key: ved_live_<prefix>_<secret>`
- **Security**: Keys are hashed using **Argon2id** with salt before persistence in PostgreSQL. Fast authentication is accelerated via dual-tier caching (in-memory LRU + Redis HMAC digest verification).
- **Swagger Authorization**:
  1. Click **Authorize 🔓**.
  2. Under **x-api-key (apiKey, Header)**, enter your API key (e.g. `ved_live_d84b25914cf145d6848e28c04ec5cba7_9f83ab2c4e61d85203ef189b`).
  3. Click **Authorize**.

---

## ⚠️ Error Handling & Response Envelopes

All errors thrown by the backend are formatted by the global [`AllExceptionsFilter`](services/src/utils/all-exceptions.filter.ts). Internal database errors and stack traces are masked from users, and sensitive URL query tokens are sanitized in server logs.

### 1. Standard Error Envelope (`ErrorResponseDto`)
Returned for `401 Unauthorized`, `403 Forbidden`, `404 Not Found`, `413 Payload Too Large`, and `500 Internal Server Error`:

```json
{
  "statusCode": 403,
  "timestamp": "2026-10-27T12:00:00.000Z",
  "path": "/api/v1/videos/init",
  "error": "ForbiddenException",
  "message": "Storage quota cap exceeded for current capacity limit"
}
```

### 2. Validation Error Envelope (`ValidationErrorResponseDto`)
Returned for `400 Bad Request` when DTO constraints fail:

```json
{
  "statusCode": 400,
  "timestamp": "2026-10-27T12:00:00.000Z",
  "path": "/api/v1/videos/init",
  "error": "Bad Request",
  "message": [
    "title must be a string",
    "size must be a positive integer greater than 0",
    "slug must contain only lowercase alphanumeric characters and hyphens (e.g. my-awesome-video)"
  ]
}
```

---

## 📖 Complete Endpoint Reference

### 1. System & Health

#### `GET /api`
- **Tag**: `System`
- **Auth**: Public (No authentication required)
- **Summary**: Platform root welcome status
- **Response**: `200 OK`
  ```text
  Hello World!
  ```

#### `GET /api/v1/health` (also available on `/api/health`)
- **Tag**: `Health`
- **Auth**: Public
- **Summary**: System health check and dependency connectivity
- **Response**: `200 OK` ([`HealthResponseDto`](services/src/modules/health/dto/health-response.dto.ts))
  ```json
  {
    "status": "ok",
    "service": "vedora-services",
    "version": "1.0.0",
    "timestamp": "2026-10-27T12:00:00.000Z",
    "dependencies": {
      "database": "up",
      "redis": "up"
    }
  }
  ```

---

### 2. API Key Management (`/api/v1/api-keys`)
All endpoints in this module require authentication via **Bearer token** or **API key**.

#### `GET /api/v1/api-keys`
- **Summary**: List all API keys for authenticated caller.
- **Response**: `200 OK` — Array of [`ApiKeyResponseDto`](services/src/modules/api-key/dto/api-key-response.dto.ts#L3-L37)
  ```json
  [
    {
      "id": "d84b2591-4cf1-45d6-848e-28c04ec5cba7",
      "prefix": "ved_live_d84b2591",
      "createdAt": "2026-10-27T12:00:00.000Z",
      "lastUsedAt": "2026-10-27T12:30:00.000Z",
      "revokedAt": null
    }
  ]
  ```

#### `POST /api/v1/api-keys`
- **Summary**: Generate a new API key.
- **Security Note**: Plaintext secret key is returned **only once**.
- **Response**: `201 Created` — [`CreatedApiKeyResponseDto`](services/src/modules/api-key/dto/api-key-response.dto.ts#L39-L64)
  ```json
  {
    "id": "d84b2591-4cf1-45d6-848e-28c04ec5cba7",
    "key": "ved_live_d84b25914cf145d6848e28c04ec5cba7_9f83ab2c4e61d85203ef189b",
    "prefix": "ved_live_d84b2591",
    "createdAt": "2026-10-27T12:00:00.000Z"
  }
  ```

#### `POST /api/v1/api-keys/:id/regenerate`
- **Summary**: Revoke existing key and return a newly generated replacement.
- **Path Parameter**: `id` (UUID or key prefix).
- **Response**: `200 OK` — [`CreatedApiKeyResponseDto`](services/src/modules/api-key/dto/api-key-response.dto.ts#L39-L64)

#### `POST /api/v1/api-keys/:id/revoke` & `DELETE /api/v1/api-keys/:id`
- **Summary**: Revoke an API key and invalidate Redis and memory caches immediately.
- **Path Parameter**: `id` (UUID).
- **Response**: `200 OK` — [`ActionSuccessResponseDto`](services/src/common/dto/error-response.dto.ts#L76-L92)
  ```json
  {
    "success": true,
    "id": "d84b2591-4cf1-45d6-848e-28c04ec5cba7"
  }
  ```

---

### 3. Playlists (`/api/v1/playlists`)
Protected by [`DualAuthGuard`](services/src/guards/dual-auth.guard.ts). Enforces an atomic account quota of **10 playlists maximum** via PostgreSQL transaction advisory locks ([`ADR-004`](docs/decisions/ADR-004-database-quota-concurrency.md)).

#### `POST /api/v1/playlists`
- **Summary**: Create a new playlist.
- **Request Body**: [`CreatePlaylistDto`](services/src/modules/playlist/dto/create-playlist.dto.ts)
  ```json
  {
    "name": "Frontend Architecture Masterclass",
    "description": "Curated deep-dives into modern web development and streaming"
  }
  ```
- **Response**: `201 Created` — [`PlaylistResponseDto`](services/src/modules/playlist/dto/playlist-response.dto.ts)
  ```json
  {
    "id": "a0b1c2d3-e4f5-4a6b-8c9d-0e1f2a3b4c5d",
    "userId": "user_2NNEqL2Kz9X4abcdef123456",
    "name": "Frontend Architecture Masterclass",
    "description": "Curated deep-dives into modern web development and streaming",
    "playlistLimit": 100,
    "totalVideos": 0,
    "createdAt": "2026-10-27T12:00:00.000Z"
  }
  ```
- **Errors**: `400 Bad Request` if quota $\ge 10$ or validation fails.

#### `GET /api/v1/playlists`
- **Summary**: List all playlists belonging to user, sorted by `created_at DESC`.
- **Response**: `200 OK` — Array of [`PlaylistResponseDto`](services/src/modules/playlist/dto/playlist-response.dto.ts).

#### `GET /api/v1/playlists/:id`
- **Summary**: Get playlist details by UUID.
- **Response**: `200 OK` — [`PlaylistResponseDto`](services/src/modules/playlist/dto/playlist-response.dto.ts).
- **Errors**: `404 Not Found`.

#### `PUT /api/v1/playlists/:id`
- **Summary**: Update playlist name or description.
- **Request Body**: [`UpdatePlaylistDto`](services/src/modules/playlist/dto/update-playlist.dto.ts)
  ```json
  {
    "name": "Advanced Frontend Architecture",
    "description": "Updated syllabus and module references"
  }
  ```
- **Response**: `200 OK` — [`PlaylistResponseDto`](services/src/modules/playlist/dto/playlist-response.dto.ts).

#### `DELETE /api/v1/playlists/:id`
- **Summary**: Delete a playlist and unlink videos.
- **Response**: `200 OK` — [`ActionSuccessResponseDto`](services/src/common/dto/error-response.dto.ts#L76-L92)

---

### 4. Video Ingestion & Processing (`/api/v1/videos`)
Protected by [`DualAuthGuard`](services/src/guards/dual-auth.guard.ts) and [`UploadVideoGuard`](services/src/guards/upload-video.guard.ts).

> 🎥 **Walkthrough Evidence**: Direct-to-cloud upload execution, non-blocking sidebar transfer telemetry, and adaptive playback are demonstrated in the **[Application Walkthrough Video](../assets/demo/main-walkthrough.mp4)**. The underlying storage hierarchy is inspected in the **[Cloudflare R2 Storage Walkthrough Video](../assets/demo/R2.mp4)**.

#### Recovering an upload

1. Persist a fresh opaque key with the exact initialization metadata before the first request. Send one optional `Idempotency-Key` header containing 1–255 visible ASCII characters excluding commas and spaces. The SDK accepts `client.videos.init(metadata, { idempotencyKey })` and `client.videos.upload(file, metadata, { idempotencyKey })`. Omitting it preserves independent calls. Use the same owner, key and identical metadata to recover an uncertain initialization or refresh URLs before completion. Keep array order stable.
2. PUT each part to its returned URL. R2 URLs expire after one hour. Configure storage CORS to expose `ETag` to the browser. The SDK fails if it cannot read a real tag. Save the video ID, key, upload ID, duration and ordered tags securely before submitting completion. Never log credentials, signed URLs or upload identifiers.
3. For recovery across process restarts, use the separate initialization and completion calls. After a lost completion response, call `client.videos.complete(savedRequest)` with the same evidence, including the same tag quoting. The SDK supplies zero if duration is omitted. A frozen or closed upload cannot be reopened by repeating initialization. The convenience uploader does not persist a recovery journal.

[ADR-023](../decisions/ADR-023-recoverable-uploads.md) covers legacy evidence, unknown creation and rollout. [BUG-028](../bug-fixes/BUG-028-recoverable-uploads.md) lists failure tests.

#### `POST /api/v1/videos/init`
- **Summary**: Authorize and initialize a direct-to-cloud upload.
- The service checks the optional owner-scoped key under the quota lock before charging raw size plus estimated rendition bytes. It commits a new video and session before initiating storage. The default single-file limit is 10 GiB and default per-user capacity is 500 GiB. The provider inventory cannot exceed 10,000 parts.
- **Request Body**: [`CreateVideoInitDto`](../../services/src/modules/videos/dto/create-video-init.dto.ts)
  ```json
  {
    "title": "Vedora Direct Upload Tutorial",
    "slug": "vedora-direct-upload-tutorial",
    "size": 104857600,
    "duration": 120,
    "resolutions": ["720p", "1080p"],
    "playlistId": "a0b1c2d3-e4f5-4a6b-8c9d-0e1f2a3b4c5d",
    "description": "In-depth demonstration of multipart upload pipeline and HLS transcode ladder",
    "tags": ["tutorial", "streaming", "hls"],
    "generateSubtitles": true,
    "includeWatermark": false
  }
  ```
- **Response** — `201 Created` [VideoInitResponseDto](../../services/src/modules/videos/dto/video-response.dto.ts). This example shows only the first of 20 local URLs.
  ```json
  {
    "video": {
      "id": "3fa85f64-5717-4562-b3fc-2c963f66afa6",
      "userId": "user_2NNEqL2Kz9X4abcdef123456",
      "playlistId": "a0b1c2d3-e4f5-4a6b-8c9d-0e1f2a3b4c5d",
      "title": "Vedora Direct Upload Tutorial",
      "slug": "vedora-direct-upload-tutorial",
      "description": "In-depth demonstration of multipart upload pipeline and HLS transcode ladder",
      "tags": ["tutorial", "streaming", "hls"],
      "storageKey": "raw/local/3fa85f64-5717-4562-b3fc-2c963f66afa6.mp4",
      "bucketId": "vedora-local",
      "size": 104857600,
      "estimatedTranscodedSize": 157286400,
      "transcodedSize": null,
      "duration": 120,
      "status": "uploading",
      "resolutions": ["720p", "1080p"],
      "thumbnailUrl": null,
      "generateSubtitles": true,
      "includeWatermark": false,
      "masterM3u8Key": null,
      "createdAt": "2026-10-27T12:00:00.000Z",
      "updatedAt": "2026-10-27T12:00:00.000Z"
    },
    "uploadData": {
      "objectId": "vdr_upl_b16685fb-7536-415e-8ad2-7339e8124911",
      "key": "raw/local/3fa85f64-5717-4562-b3fc-2c963f66afa6.mp4",
      "uploadId": "vdr_upl_b16685fb-7536-415e-8ad2-7339e8124911",
      "partSize": 5242880,
      "parts": [
        {
          "partNumber": 1,
          "url": "http://localhost:8080/api/v1/storage/mock-upload?bucketId=vedora-local&key=raw%2Flocal%2F3fa85f64-5717-4562-b3fc-2c963f66afa6.mp4&partNumber=1&uploadId=vdr_upl_b16685fb-7536-415e-8ad2-7339e8124911"
        }
      ]
    },
    "bucketId": "vedora-local"
  }
  ```
- **Errors**:
  - `400 Bad Request`: Validation failure on slug, size, or title, file size exceeding single-file safeguard limit (10 GiB), or storage quota exceeded (active storage + incoming reservation exceeds user capacity limit).
  - `401 Unauthorized`: Missing or invalid token.
  - `409 Conflict` covers different inputs for the same key or a session no longer accepting parts.
  - `413 Payload Too Large` applies to initialization JSON above 100 KiB.
  - `503 Service Unavailable` can indicate an outstanding or uncertain creation. Retry with the same key and escalate persistent uncertainty for reconciliation.

#### `POST /api/v1/videos/complete`
- **Summary**: Confirm upload completion and trigger background transcoding.
- This one-part example illustrates [CompleteVideoUploadDto](../../services/src/modules/videos/dto/complete-video-upload.dto.ts). Use the original file's entire ordered inventory.
  ```json
  {
    "videoId": "3fa85f64-5717-4562-b3fc-2c963f66afa6",
    "storageKey": "raw/local/3fa85f64-5717-4562-b3fc-2c963f66afa6.mp4",
    "duration": 120,
    "uploadId": "vdr_upl_b16685fb-7536-415e-8ad2-7339e8124911",
    "parts": [
      {
        "PartNumber": 1,
        "ETag": "\"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad\""
      }
    ]
  }
  ```
- **200** returns the video after verified storage and the database commit. An exact replay returns its current state without a second count or dispatch. The sample shows one part. A 100 MiB video requires all 20 entries.
- **400** indicates malformed input. **409** indicates conflicting identity, completion evidence, playlist ownership or state. **413** indicates JSON above 2 MiB. **503** can indicate contention, an expired claim or unavailable verification. Back off and replay the exact original completion request. Never infer success from a timeout.

#### `POST /api/v1/videos/:id/retry`

The owner may retry a failed video. A 200 response returns the reserved video with queue delivery potentially pending. A 400 indicates an ineligible state, a changed attempt including a concurrent retry winner, an absent or whitespace-only storage key, exhausted identity space or insufficient active storage capacity. A quota refusal leaves the failed attempt and open history unchanged. Free capacity before retrying. Refresh status before taking further action. A missing or foreign video yields 404. [ADR-014](../decisions/ADR-014-job-cycle.md) explains why a new processing cycle can begin above attempt three.

[Automatic scheduling](../decisions/ADR-019-retry-scheduling.md) defaults off. An uploaded video awaiting a deadline remains ineligible for owner retry (400). A successful retry starts a fresh cycle and resolves any matching open terminal record in one transaction, even during a pause. A [rejected source mapping](../bug-fixes/BUG-024-retry-scheduling.md) leaves the failed attempt and open history intact. Refresh status and correct the source before retrying.

[Dead-letter review](../v2/transcode-dlq-runbook.md) is read-only. Only the current owner can request a retry. Concurrent requests have one reservation winner. The application uses current metadata and preserves earlier resolutions. No public list, bulk replay or quarantine endpoint exists. [ADR-020](../decisions/ADR-020-dlq-operations.md) covers retention and [BUG-025](../bug-fixes/BUG-025-dlq-operations.md) documents failed removal and redaction tests.

#### `GET /api/v1/videos`
- **Summary**: List all videos for authenticated caller.
- **Query Parameter**: `playlistId` (optional UUID filter).
- **Response**: `200 OK` — Array of [`VideoResponseDto`](services/src/modules/videos/dto/video-response.dto.ts#L46-L173).

#### `GET /api/v1/videos/:id`
- **Summary**: Fetch video details, master HLS playlist path, and transcoding status.
- **Response**: `200 OK` — [`VideoResponseDto`](services/src/modules/videos/dto/video-response.dto.ts#L46-L173).

#### `DELETE /api/v1/videos/:id`
- **200** removes the video and releases its active reservation. A confirmed playlist member decrements the count once, even after failure. Unproven historical membership requires review. [Cleanup evidence](../decisions/ADR-025-quota-deletion.md) is recorded. Physical objects may remain.
- **404** covers missing, previously deleted or foreign videos. **409** means membership, total or storage ownership conflicts. Stop and request [operator review](../v2/transcode-dlq-runbook.md#review-playlist-and-deletion-evidence). **503** indicates transaction unavailability. Check current state and back off before retrying.
- **Response**: `200 OK` — [`ActionSuccessResponseDto`](../../services/src/common/dto/error-response.dto.ts#L81)

---

### 5. Storage & Chunk Streaming (`/api/v1/storage`)

#### `PUT /api/v1/storage/mock-upload`
- Send the exact binary chunk as `application/octet-stream` to the supplied local URL. It includes mandatory `bucketId` (vedora-local), `key`, `uploadId` and one-based `partNumber` query parameters. Each part is 5 MiB except the final remainder. Identical retries are allowed until sealing. A different body cannot replace a stored part.
- **Headers Returned**: `ETag: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"`
- **Response**: `200 OK` — [`StorageUploadResponseDto`](../../services/src/infra/storage/dto/storage-upload-response.dto.ts)
  ```json
  {
    "success": true,
    "partNumber": 1,
    "uploadId": "vdr_upl_b16685fb-7536-415e-8ad2-7339e8124911",
    "etag": "\"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad\""
  }
  ```

#### `GET /api/v1/storage/stream`
- Bound local objects support byte ranges. A bound remote raw preview may return `307 Temporary Redirect` to the configured HTTPS origin. Never use a local shadow when the remote bucket changes.
- **Query Parameter**: `key` (required storage key path, e.g. `videos/vid-1/master.m3u8` or raw mp4).
- **Request Header**: `Range: bytes=0-1048575` (optional)
- **Responses**:
  - `200 OK`: Full video binary stream or manifest content.
  - `206 Partial Content`: Chunk range with `Content-Range: bytes 0-1048575/104857600`.
  - `307 Temporary Redirect`: Redirect to fallback test stream if local file missing.

---

#### `GET /api/v1/storage/hls/{path}`

Use the player’s returned `streamUrl`. Resolve variant and segment URIs relative to their parent playlist. The gateway checks the published pointer, recorded object and pinned bytes on every generation request. Full reads return 200. A single satisfiable `Range` returns 206 and an unsatisfiable range returns 416. Missing or unpublished assets return 404. Unavailable verification or corrupt content can return 503. Missing playlists cannot serve raw previews. Legacy masters and explicit raw preview URLs remain supported. [Deployment prerequisites](../decisions/ADR-024-artifact-publication.md#deployment-and-rollback) and [failure evidence](../bug-fixes/BUG-029-artifact-publication.md).

### 6. Transcoding Engine (`/api/v1/transcoder`)

> 📸 **Execution Evidence**: Real-world worker terminal execution logs (Redis job claiming, FFprobe metadata analysis, multi-resolution ladder packaging) are captured in **[Transcoding Execution Logs](../assets/screenshots/transcoding-logs.png)**.

#### `POST /api/v1/transcoder/webhook`

Sign the raw JSON with HMAC-SHA256. Send the exact version 1 staged result for either outcome. The migration marker limits legacy callbacks to pre-cutover attempts. Inspect success on HTTP 200 and preserve the receipt for safe replay. See [the payload and retry contract](WEBHOOKS_AND_EVENTS.md#request-payload-transcoderwebhookdto) and [schema](SCHEMAS_AND_MODELS.md#transcoderwebhookdto).

#### `POST /api/v1/transcoder/process/:videoId`
- **Auth**: Protected by [`DualAuthGuard`](services/src/guards/dual-auth.guard.ts).
- **Summary**: Request dispatch of an owned, uploaded video. The server uses the stored UUID, source and rendition settings. No body is required.
- **Response**: `202 Accepted` — [`TranscoderProcessResponseDto`](SCHEMAS_AND_MODELS.md#transcoderprocessresponsedto)
  ```json
  {
    "status": "enqueued",
    "videoId": "3fa85f64-5717-4562-b3fc-2c963f66afa6"
  }
  ```

---

#### Manual dispatch outcomes

| HTTP | Meaning and caller action |
| --- | --- |
| 202 | Redis confirmed publication or the exact current job is already in the main queue. Poll the video status for processing progress. |
| 401 | Authenticate before submitting. |
| 404 | Video missing or owned by another user. Check the ID and credentials. |
| 409 | Ineligible state, missing source, or a scheduled retry that is early or paused. Refresh video status. Do not force another dispatch. |
| 503 | Delivery unconfirmed, including when only a processing-list copy exists. Check status before retrying with backoff. The job may still run. |

Clients that previously assumed unconditional acceptance must handle these outcomes. Upload completion still runs dispatch asynchronously. [Recovery](../bug-fixes/BUG-021-dispatch-recovery.md) can redeliver the same attempt. A processing-list entry alone does not confirm a 202 response. See [BUG-018](../bug-fixes/BUG-018-transcode-dispatch.md) and the [OpenAPI contract](../openapi.json).

### 7. Player Settings & Public Embeds (`/api/v1/player-settings`)

#### `GET /api/v1/player-settings`
- **Auth**: Protected.
- **Summary**: Get custom player styling, brand accent colors, controls, and watermark settings.
- **Response**: `200 OK` — [`PlayerSettingsResponseDto`](services/src/modules/player-settings/dto/player-settings-response.dto.ts#L3-L73)

#### `PUT /api/v1/player-settings`
- **Auth**: Protected.
- **Summary**: Update player theme, colors, watermark position, and toolbar controls.
- **Request Body**: [`UpdatePlayerSettingsDto`](services/src/modules/player-settings/dto/update-player-settings.dto.ts)
  ```json
  {
    "primaryColor": "#3b82f6",
    "controlBarBg": "rgba(0, 0, 0, 0.7)",
    "playIconStyle": "glow",
    "watermarkUrl": "https://cdn.vedora.com/watermarks/user_123.png",
    "watermarkPosition": "bottom-right",
    "watermarkOpacity": 80,
    "enableSubtitles": true,
    "enabledControls": [
      "Play / Pause",
      "10s Backward",
      "10s Forward",
      "Full Screen",
      "Volume",
      "Progress",
      "Settings"
    ]
  }
  ```
- **Response**: `200 OK` — [`PlayerSettingsResponseDto`](services/src/modules/player-settings/dto/player-settings-response.dto.ts#L3-L73).

#### `GET /api/v1/player-settings/public/:videoId`
- **Auth**: Public (Consumed by iframe player embeds and SDK components).
- **Summary**: Resolves video stream URL (.m3u8 / MP4) and player watermark configuration without authentication.
- **Response**: `200 OK` — [`PublicPlayerConfigResponseDto`](services/src/modules/player-settings/dto/player-settings-response.dto.ts#L75-L157)
  ```json
  {
    "videoId": "3fa85f64-5717-4562-b3fc-2c963f66afa6",
    "title": "Vedora Direct Upload Tutorial",
    "streamUrl": "http://localhost:8080/api/v1/storage/hls/videos/3fa85f64-5717-4562-b3fc-2c963f66afa6/a0b1c2d3-e4f5-4a6b-8c9d-0e1f2a3b4c5d/master.m3u8",
    "primaryColor": "#3b82f6",
    "controlBarBg": "rgba(0, 0, 0, 0.7)",
    "playIconStyle": "default",
    "watermarkUrl": "https://cdn.vedora.com/branding/vedora-watermark.png",
    "watermarkText": "Powered by Vedora",
    "watermarkPosition": "bottom-right",
    "watermarkOpacity": 80,
    "enableSubtitles": true,
    "enabledControls": ["Play / Pause", "10s Backward", "10s Forward", "Full Screen", "Volume", "Progress"],
    "isFreeTier": true
  }
  ```

---

### 8. Analytics & Telemetry (`/api/v1/analytics`)

#### `POST /api/v1/analytics/segment-ping`
- **Auth**: Public.
- **Summary**: Lightweight playback heartbeat ping ingested every 10 seconds during viewer playback.
- **Headers**:
  - `user-agent`: Client browser string for device and browser classification.
  - `referer`: Host page URL.
  - `cf-ipcountry`: Country code from edge CDN.
- **Request Body**: [`SegmentPingDto`](services/src/modules/analytics/dto/segment-ping.dto.ts)
  ```json
  {
    "videoId": "3fa85f64-5717-4562-b3fc-2c963f66afa6",
    "sessionId": "sess_9f83a2bc4e61",
    "watchDurationSeconds": 10,
    "segmentsRequested": 2
  }
  ```
- **Response**: `200 OK` — [`SegmentPingResponseDto`](services/src/modules/analytics/dto/analytics-response.dto.ts#L3-L9)
  ```json
  {
    "acknowledged": true
  }
  ```

#### `GET /api/v1/analytics/metrics`
- **Auth**: Protected.
- **Summary**: Aggregated analytics metrics over a selected time window.
- **Query Parameters**:
  - `window`: `'7d' | '30d' | '90d'` (default `'30d'`).
  - `videoId`: optional UUID filter.
- **Response**: `200 OK` — [`MetricsResponseDto`](services/src/modules/analytics/dto/analytics-response.dto.ts#L79-L131)
  ```json
  {
    "totalViews": 1250,
    "totalWatchTimeSeconds": 110000,
    "totalWatchTimeMinutes": 1833,
    "uniqueViewers": 940,
    "avgDurationSeconds": 88,
    "deviceBreakdown": [
      { "name": "desktop", "value": 65, "color": "#3b82f6" },
      { "name": "mobile", "value": 30, "color": "#10b981" },
      { "name": "tablet", "value": 5, "color": "#f59e0b" }
    ],
    "browserBreakdown": [
      { "browser": "Chrome", "share": 72.5 },
      { "browser": "Safari", "share": 18.2 },
      { "browser": "Firefox", "share": 6.1 },
      { "browser": "Edge", "share": 3.2 }
    ],
    "viewsOverTime": [
      { "date": "2026-10-25", "views": 120 },
      { "date": "2026-10-26", "views": 155 },
      { "date": "2026-10-27", "views": 180 }
    ],
    "topVideos": [
      {
        "id": "3fa85f64-5717-4562-b3fc-2c963f66afa6",
        "title": "Vedora Direct Upload Tutorial",
        "views": 850,
        "watchTimeMinutes": 1250,
        "avgDurationSeconds": 88
      }
    ]
  }
  ```

---

### 9. Open-Source Technical Safeguards

Vedora operates as a 100% open-source MIT video infrastructure platform without subscription plans, paywalls, or billing services:
- **Single File Upload Limit**: Defaults to 10 GiB per file (configurable via `MAX_FILE_SIZE_BYTES`).
- **User Storage Capacity**: Defaults to 500 GiB active storage per user (configurable via `USER_STORAGE_CAP_BYTES`).
- **Resolution Entitlement**: All users have full access to encode up to 1080p full HD adaptive ladders.
- **Concurrent Quota Locking**: Quotas are enforced atomically using PostgreSQL advisory locks (`pg_advisory_xact_lock`).

---

## 🛠️ Testing & Importing the OpenAPI Specification

### Regenerating `docs/openapi.json`
Run the automated documentation test to export the latest OpenAPI document:
```bash
npm --prefix services run test -- src/swagger.spec.ts
```

### Importing into API Clients
1. **Postman**: Click **Import** -> Select file -> Choose [`docs/openapi.json`](docs/openapi.json).
2. **Insomnia**: Click **Create** -> **Import from File** -> Choose [`docs/openapi.json`](docs/openapi.json).
3. **TypeScript Client Generation**:
   ```bash
   npx @openapitools/openapi-generator-cli generate \
     -i docs/openapi.json \
     -g typescript-axios \
     -o clients/typescript
   ```
