# Vedora — Schemas & Data Models Reference

This document provides a comprehensive dictionary of all Data Transfer Objects (DTOs), request bodies, response models, and error envelopes registered in Vedora's Swagger / OpenAPI 3.0 specification.

---

## 📌 Table of Contents

1. [Standard Envelopes & Error Models](#1-standard-envelopes--error-models)
2. [Health & Diagnostics Models](#2-health--diagnostics-models)
3. [API Key Management Models](#3-api-key-management-models)
4. [Playlist Models](#4-playlist-models)
5. [Video Ingestion & Catalog Models](#5-video-ingestion--catalog-models)
6. [Storage & Multipart Models](#6-storage--multipart-models)
7. [Transcoding Engine Models](#7-transcoding-engine-models)
8. [Player Settings & Embed Models](#8-player-settings--embed-models)
9. [Analytics & Telemetry Models](#9-analytics--telemetry-models)
10. [Technical Ingestion Safeguards](#10-technical-ingestion-safeguards)

---

## 1. Standard Envelopes & Error Models

Defined in [`services/src/common/dto/error-response.dto.ts`](services/src/common/dto/error-response.dto.ts).

### `ErrorResponseDto`
Returned for `401`, `403`, `404`, `413`, and `500` HTTP exceptions.

| Field | Type | Required | Description | Example |
| :--- | :--- | :--- | :--- | :--- |
| `statusCode` | `number` | Yes | HTTP status code | `403` |
| `timestamp` | `string` | Yes | ISO 8601 UTC timestamp of the error | `2026-10-27T12:00:00.000Z` |
| `path` | `string` | Yes | Request URI path that generated the exception | `/api/v1/videos/init` |
| `error` | `string` | Yes | High-level HTTP error category or exception name | `ForbiddenException` |
| `message` | `string` | Yes | Human-readable explanation of failure | `Storage quota exceeded. Current active storage plus incoming reservation exceeds storage capacity limit` |

### `ValidationErrorResponseDto`
Returned for `400 Bad Request` when class-validator constraints fail on request payloads.

| Field | Type | Required | Description | Example |
| :--- | :--- | :--- | :--- | :--- |
| `statusCode` | `number` | Yes | HTTP status code (always 400) | `400` |
| `timestamp` | `string` | Yes | ISO 8601 UTC timestamp | `2026-10-27T12:00:00.000Z` |
| `path` | `string` | Yes | Request URI path | `/api/v1/videos/init` |
| `error` | `string` | Yes | Error name | `Bad Request` |
| `message` | `string[]` | Yes | Array of validation constraint violation messages | `["title must be a string", "size must be a positive integer"]` |

### `ActionSuccessResponseDto`
Generic confirmation response for mutation or deletion operations.

| Field | Type | Required | Description | Example |
| :--- | :--- | :--- | :--- | :--- |
| `success` | `boolean` | Yes | Whether the operation completed successfully | `true` |
| `id` | `string` | No | Identifier of the affected entity (optional) | `3fa85f64-5717-4562-b3fc-2c963f66afa6` |

---

## 2. Health & Diagnostics Models

Defined in [`services/src/modules/health/dto/health-response.dto.ts`](services/src/modules/health/dto/health-response.dto.ts).

### `HealthResponseDto`
Status report returned by `GET /api/v1/health`.

| Field | Type | Description | Example |
| :--- | :--- | :--- | :--- |
| `status` | `'ok' \| 'degraded'` | System health status | `'ok'` |
| `service` | `string` | Service identifier | `'vedora-services'` |
| `version` | `string` | Application semantic version | `'1.0.0'` |
| `timestamp` | `string` | Current server ISO timestamp | `'2026-10-27T12:00:00.000Z'` |
| `dependencies` | `HealthDependenciesDto` | State of database and Redis connections | `{"database": "up", "redis": "up"}` |

---

## 3. API Key Management Models

Defined in [`services/src/modules/api-key/dto/api-key-response.dto.ts`](services/src/modules/api-key/dto/api-key-response.dto.ts).

### `ApiKeyResponseDto`
Safe API key metadata returned in `GET /api/v1/api-keys`. Plaintext secret is never included.

| Field | Type | Description | Example |
| :--- | :--- | :--- | :--- |
| `id` | `string` (UUID) | Unique API key database record ID | `'d84b2591-4cf1-45d6-848e-28c04ec5cba7'` |
| `prefix` | `string` | First 16 characters used for identification | `'ved_live_d84b2591'` |
| `createdAt` | `string` | ISO timestamp of key generation | `'2026-10-27T12:00:00.000Z'` |
| `lastUsedAt` | `string \| null` | Debounced last activity timestamp | `'2026-10-27T12:30:00.000Z'` |
| `revokedAt` | `string \| null` | Revocation timestamp (null if active) | `null` |

### `CreatedApiKeyResponseDto`
Returned on key generation (`POST /api/v1/api-keys`) or regeneration.

| Field | Type | Description | Example |
| :--- | :--- | :--- | :--- |
| `id` | `string` (UUID) | Unique key identifier | `'d84b2591-4cf1-45d6-848e-28c04ec5cba7'` |
| `key` | `string` | **Plaintext secret key (shown only once)** | `'ved_live_d84b25914cf145d6848e28c04ec5cba7_9f83ab2c4e61d85203ef189b'` |
| `prefix` | `string` | Public key prefix | `'ved_live_d84b2591'` |
| `createdAt` | `string` | Key creation timestamp | `'2026-10-27T12:00:00.000Z'` |

---

## 4. Playlist Models

Defined in [`services/src/modules/playlist/dto/`](services/src/modules/playlist/dto/).

### `CreatePlaylistDto`
| Field | Type | Required | Constraints | Description |
| :--- | :--- | :--- | :--- | :--- |
| `name` | `string` | Yes | Min: 1, Max: 100 | Display title of playlist |
| `description` | `string` | No | Max: 500 | Optional description |

### `PlaylistResponseDto`
| Field | Type | Description | Example |
| :--- | :--- | :--- | :--- |
| `id` | `string` (UUID) | Playlist unique ID | `'a0b1c2d3-e4f5-4a6b-8c9d-0e1f2a3b4c5d'` |
| `userId` | `string` | Owner user ID | `'user_2NNEqL2Kz9X4abcdef123456'` |
| `name` | `string` | Playlist name | `'Frontend Architecture Masterclass'` |
| `description` | `string \| null` | Playlist description | `'Curated deep-dives into modern web development'` |
| `playlistLimit` | `number` | Per-user playlist quota ceiling | `10` |
| `totalVideos` | `number` | Number of videos linked to playlist | `0` |
| `createdAt` | `string` | Creation timestamp | `'2026-10-27T12:00:00.000Z'` |

---

## 5. Video Ingestion & Catalog Models

[Quota and deletion](../decisions/ADR-025-quota-deletion.md) retain the existing retry video and deletion confirmation shapes. A retry can return 400 for insufficient capacity. Deletion can return 409 for inconsistent evidence or 503 for transaction unavailability. A successful deletion confirms database removal only. Membership reports, cleanup intents and deletion reviews are internal.

[Retry storage](../decisions/ADR-018-retry-storage.md) is internal. Video responses expose no retry deadline, dead-letter history or quarantine digest. [Guarded scheduling](../decisions/ADR-019-retry-scheduling.md) reuses the uploaded state while waiting. [Quarantine and retention](../decisions/ADR-020-dlq-operations.md) use internal tables only. Malformed deliveries have no attributed video or replay payload.

Defined in [`services/src/modules/videos/dto/`](../../services/src/modules/videos/dto/).

### `CreateVideoInitDto`
Request body for `POST /api/v1/videos/init` (100 KiB JSON). The optional [Idempotency-Key header](README.md#recovering-an-upload) stays outside the body. Session digests, versions and claims are internal.

| Field | Type | Required | Constraints | Description |
| :--- | :--- | :--- | :--- | :--- |
| `title` | `string` | Yes | 1-255 chars | Video display title |
| `slug` | `string` | Yes | Regex: `^[a-z0-9]+(?:-[a-z0-9]+)*$` | URL-safe slug |
| `size` | `number` | Yes | Positive integer (> 0 bytes) | Raw input file size |
| `duration` | `number` | No | Nonnegative integer seconds | Video duration in seconds |
| `resolutions` | `string[]` | No | Enum: `['360p', '480p', '720p', '1080p']` | Maximum quality ceiling for adaptive HLS ladder (e.g. `'720p'` generates 360p + 480p + 720p) |
| `playlistId` | `string` | No | Valid UUID | Optional playlist attachment |
| `description` | `string` | No | Max: 2000 chars | Video description |
| `tags` | `string[]` | No | Array of strings | Categorization tags |
| `generateSubtitles` | `boolean` | No | Default: `false` | Subtitle track flag |
| `includeWatermark` | `boolean` | No | Default: `false` | Custom watermark toggle |

### `CompleteVideoUploadDto`
The completion JSON limit is 2 MiB. A mismatched receipt conflicts even after success. Persist the exact request for retries. See [ADR-023](../decisions/ADR-023-recoverable-uploads.md) and [BUG-028](../bug-fixes/BUG-028-recoverable-uploads.md).

| Field | Type | Required | Description |
| :--- | :--- | :--- | :--- |
| `videoId` | `string` (UUID) | Yes | Identifier returned by `init` |
| `storageKey` | `string` | Yes | Storage key returned by `init` |
| `duration` | `number` | Yes | Integer seconds from 0 to 2147483647. Zero retains the prior estimate. |
| `uploadId` | `string` | Yes | Multipart upload session ID |
| `parts` | `CompletedPartDto[]` | Yes | Exactly `ceil(size / 5242880)` entries up to 10,000. Each has integer `PartNumber` from 1 without gaps and the original `ETag` (64 lowercase hex digits locally, 32 on R2, optionally quoted). |

### `VideoResponseDto`
Catalog record for video entity:

| Field | Type | Description | Example |
| :--- | :--- | :--- | :--- |
| `id` | `string` (UUID) | Video ID | `'3fa85f64-5717-4562-b3fc-2c963f66afa6'` |
| `userId` | `string` | Owner ID | `'user_2NNEqL2Kz9X4abcdef123456'` |
| `playlistId` | `string \| null` | Playlist ID | `'a0b1c2d3-e4f5-4a6b-8c9d-0e1f2a3b4c5d'` |
| `title` | `string` | Video title | `'Vedora Direct Upload Tutorial'` |
| `slug` | `string` | URL slug | `'vedora-direct-upload-tutorial'` |
| `status` | `string` | `'uploading' \| 'uploaded' \| 'processing' \| 'ready' \| 'failed'` | `'ready'` |
| `size` | `number` | Raw byte size | `104857600` |
| `estimatedTranscodedSize` | `number` | Quota reservation | `157286400` |
| `transcodedSize` | `number \| null` | Final size | `142606336` |
| `duration` | `number` | Duration (sec) | `120` |
| `masterM3u8Key` | `string \| null` | HLS master manifest storage key | `'videos/.../master.m3u8'` |

---

## 6. Storage & Multipart Models

Defined in [`services/src/infra/storage/dto/storage-upload-response.dto.ts`](../../services/src/infra/storage/dto/storage-upload-response.dto.ts).

### `StorageUploadResponseDto`
`PUT /api/v1/storage/mock-upload` requires the exact `bucketId`, `key`, `uploadId` and one-based `partNumber` from the URL. The local SHA-256 ETag appears in the header and response body.

| Field | Type | Description | Example |
| :--- | :--- | :--- | :--- |
| `success` | `boolean` | Upload success confirmation | `true` |
| `partNumber` | `number` | 1-based sequential part index | `1` |
| `uploadId` | `string` | Multipart upload session ID | `'vdr_upl_b16685fb-7536-415e-8ad2-7339e8124911'` |
| `etag` | `string` | S3-compatible chunk ETag identifier | `'"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"'` |

---

## 7. Transcoding Engine Models

Defined in [`services/src/modules/transcoder/dto/`](../../services/src/modules/transcoder/dto/).

### TranscoderProcessResponseDto

`POST /api/v1/transcoder/process/:videoId` preserves the 202 body with required fields `status` (literal `enqueued`) and `videoId` (requested UUID). Acceptance confirms dispatch only. Internal [redelivery](../decisions/ADR-016-dispatch-recovery.md) preserves the identity. The worker reads source metadata from the database claim. The server uses the stored UUID internally. Missing or foreign videos return 404, ineligible videos 409 and unconfirmed publication 503. These errors use the documented `ErrorResponseDto`. See [manual dispatch outcomes](README.md#manual-dispatch-outcomes) and [ADR-013](../decisions/ADR-013-transcode-dispatch.md).

### `TranscoderWebhookDto`
Signed payload posted to `POST /api/v1/transcoder/webhook`. The three versioned fields travel together on every newly staged success or failure. Only legacy attempts explicitly marked at migration may omit the group. See [receipt encoding and retry rules](WEBHOOKS_AND_EVENTS.md#request-payload-transcoderwebhookdto) and [BUG-029](../bug-fixes/BUG-029-artifact-publication.md).

| Field | Type | Required | Description |
| :--- | :--- | :--- | :--- |
| `videoId` | `string` (UUID) | Yes | Target video ID |
| `receiptVersion` | `1` | New work | Signed receipt format |
| `generationId` | UUIDv4 | New work | Expected execution generation |
| `inventorySha256` | string | New work | Lowercase 64-digit inventory digest |
| `masterKey` | string | Conditional | Exact `videos/{videoId}/{generationId}/master.m3u8` for new work. Only a legacy failure may omit its legacy path or send an empty string. |
| `totalDuration` | `number` | Yes | Verified video duration in seconds |
| `renditions` | `string[]` | Yes | Transcoded ladders (e.g. `['720p', '1080p']`) |
| `transcodedSize` | `number` | Yes | Total bytes of all playlists and segments |
| `status` | `'completed' \| 'failed'` | Yes | Transcode outcome |
| `attempt` | `number` | Yes | Echo the exact execution identity (1-2147483647), including values above three. The internal cycle counter is separate. The [lease guard](../decisions/ADR-015-lease-ownership.md) also applies. See [ADR-014](../decisions/ADR-014-job-cycle.md). |
| `errorMessage` | `string` | No | Optional diagnostic for `'failed'`. The service stores a [fixed summary](../decisions/ADR-017-transcode-failure-policy.md) and ignores retry hints in the text. |

---

## 8. Player Settings & Embed Models

Defined in [`services/src/modules/player-settings/dto/`](services/src/modules/player-settings/dto/).

### `UpdatePlayerSettingsDto`
Request body for customizing player branding:

| Field | Type | Constraints | Example |
| :--- | :--- | :--- | :--- |
| `primaryColor` | `string` | Hex color code | `'#3b82f6'` |
| `controlBarBg` | `string` | Hex, RGB/RGBA, or `'transparent'` | `'rgba(0, 0, 0, 0.7)'` |
| `playIconStyle` | `string` | `'default' \| 'glow' \| 'minimal'` | `'glow'` |
| `watermarkUrl` | `string` | Valid URL | `'https://cdn.vedora.com/logos/brand.png'` |
| `watermarkPosition` | `string` | `'top-left' \| 'top-right' \| 'bottom-left' \| 'bottom-right'` | `'bottom-right'` |
| `watermarkOpacity` | `number` | 0 to 100 integer | `80` |
| `enableSubtitles` | `boolean` | Boolean | `true` |
| `enabledControls` | `string[]` | Array of control names | `['Play / Pause', 'Volume', 'Full Screen']` |

### `PublicPlayerConfigResponseDto`
Public model for embed players (`GET /api/v1/player-settings/public/:videoId`):
Returns the resolved streaming URL and theme settings. Under the open-source architecture, custom watermarks are enabled for all users (`isFreeTier: false`); when no custom watermark is configured, the player defaults to displaying "Powered by Vedora".

---

## 9. Analytics & Telemetry Models

Defined in [`services/src/modules/analytics/dto/`](services/src/modules/analytics/dto/).

### `SegmentPingDto`
Payload for 10-second playback heartbeat (`POST /api/v1/analytics/segment-ping`).

| Field | Type | Required | Constraints | Description |
| :--- | :--- | :--- | :--- | :--- |
| `videoId` | `string` (UUID) | Yes | Valid UUID | Target video |
| `sessionId` | `string` | Yes | Non-empty string | Client playback session ID |
| `watchDurationSeconds` | `number` | Yes | 1 to 30 | Incremental watch time |
| `segmentsRequested` | `number` | No | Positive integer | HLS segments fetched in window |

### `MetricsResponseDto`
Aggregated reporting model returned by `GET /api/v1/analytics/metrics`:
- `totalViews`: Cumulative view count
- `totalWatchTimeSeconds` / `totalWatchTimeMinutes`: Total watch duration
- `uniqueViewers`: Count of distinct pseudonymous sessions
- `avgDurationSeconds`: Average viewer engagement
- `deviceBreakdown`: Percentages for desktop, mobile, tablet
- `browserBreakdown`: Shares for Chrome, Safari, Firefox, Edge
- `viewsOverTime`: Date-indexed time-series datapoints
- `topVideos`: Ranked list of top performing media
- `countryBreakdown`: Unique visitors grouped by geographic country
- `topReferrers`: Request counts grouped by originating domain or pathname

---

## 10. Technical Ingestion Safeguards

Vedora operates as a 100% open-source MIT video infrastructure platform without subscription plans, commercial tiers, or billing gates. Technical safeguards are configured centrally in `services/src/config/plans.config.ts`:

| Safeguard | Default Value | Environment Override | Purpose |
| :--- | :--- | :--- | :--- |
| `MAX_FILE_SIZE_BYTES` | `10,737,418,240` (10 GiB) | `MAX_FILE_SIZE_BYTES` | Maximum allowed file size for a single uploaded media asset |
| `USER_STORAGE_CAP_BYTES` | `536,870,912,000` (500 GiB) | `USER_STORAGE_CAP_BYTES` | Maximum cumulative active storage capacity per user |
| `ALLOWED_RESOLUTIONS` | `['360p', '480p', '720p', '1080p']` | None | Quality ceilings available to all authenticated users |
| Quota Concurrency | Atomic Advisory Lock | None | Transactional lock (`pg_advisory_xact_lock`) prevents concurrent quota overrun |
