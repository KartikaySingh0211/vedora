# Vedora — Webhooks & Asynchronous Events Reference

This document details the webhook interfaces in the Vedora API, including cryptographic signature verification protocols, payload schemas, and procedures for testing webhooks via Swagger UI or command-line utilities.

---

## 📌 Table of Contents

1. [Webhooks Overview](#1-webhooks-overview)
2. [Transcoder Webhook (`POST /api/v1/transcoder/webhook`)](#2-transcoder-webhook-post-apiv1transcoderwebhook)
3. [Testing Webhooks Locally via Swagger UI & cURL](#3-testing-webhooks-locally-via-swagger-ui--curl)

---

## 1. Webhooks Overview

Vedora exposes an asynchronous webhook ingestion endpoint for transcoding status updates:

| Endpoint | Sender | Purpose | Signature Header | Security Mechanism |
| :--- | :--- | :--- | :--- | :--- |
| **`POST /api/v1/transcoder/webhook`** | Transcoding Worker / Cloud Worker | Notifies transcode completion or failure, reports renditions, and final storage size | `x-transcoder-signature` | HMAC-SHA256 signature calculated over raw body |

---

## 2. Transcoder Webhook (`POST /api/v1/transcoder/webhook`)

### Authentication & Signature Verification

External workers sign the exact request bytes with the configured `TRANSCODER_WEBHOOK_SECRET` (at least 32 characters after trimming). Echo the job's positive integer `attempt` on success and failure, including identities above three. The example assumes execution 4. Never substitute the cycle position. See [ADR-014](../decisions/ADR-014-job-cycle.md).

#### Header:
```
x-transcoder-signature: <hex_encoded_hmac_sha256>
Content-Type: application/json
```

#### Calculating the Signature (Node.js Example):
```typescript
import * as crypto from 'crypto';

const secret = process.env.TRANSCODER_WEBHOOK_SECRET?.trim();
if (!secret || secret.length < 32) throw new Error('Configure webhook secret');
const payload = JSON.stringify({
  videoId: '3fa85f64-5717-4562-b3fc-2c963f66afa6',
  masterKey: 'videos/3fa85f64-5717-4562-b3fc-2c963f66afa6/master.m3u8',
  totalDuration: 120,
  renditions: ['720p', '1080p'],
  transcodedSize: 142606336,
  attempt: 4,
  status: 'completed',
});

const signature = crypto
  .createHmac('sha256', secret)
  .update(payload)
  .digest('hex');
```

### Request Payload (`TranscoderWebhookDto`)
```json
{
  "videoId": "3fa85f64-5717-4562-b3fc-2c963f66afa6",
  "masterKey": "videos/3fa85f64-5717-4562-b3fc-2c963f66afa6/master.m3u8",
  "totalDuration": 120,
  "renditions": ["720p", "1080p"],
  "transcodedSize": 142606336,
  "attempt": 4,
  "status": "completed"
}
```

### Response
- **`200 OK`**:
  ```json
  {
    "success": true,
    "message": "Video marked ready"
  }
  ```
- With [guarded scheduling](../decisions/ADR-019-retry-scheduling.md) enabled, an eligible signed failure commits terminal evidence with the failed state. Free text cannot trigger an automatic retry. A stale callback creates no evidence.
- Signed callbacks may write only the matching processing attempt when both owner and lease are absent or the lease has expired. Equality counts as expired. A Redis miss cannot override a live lease. A fenced failure returns `Fenced out: failure not registered`. See [BUG-020](../bug-fixes/BUG-020-lease-ownership.md).
- Inspect `success`. An already ready video acknowledges only a completed callback matching both attempt and master key. A stale attempt or conflicting ready callback cannot overwrite the result. A registered failure also returns `success: false`.
- A registered failure stores `external failure` regardless of `errorMessage`. Continue signing the entire raw body. Avoid sending credentials or private paths. [BUG-022](../bug-fixes/BUG-022-transcode-failure-policy.md) explains the change.
- **`400 Bad Request`** for invalid payload or out-of-range attempt. **`401 Unauthorized`** for missing or invalid signing credentials. **`404 Not Found`** for unknown video.

---

## 3. Testing Webhooks Locally via Swagger UI & cURL

Use an isolated test video and a real dispatch identity. Send the identical serialized payload and matching signature in Swagger UI or via cURL. Reformatting JSON changes the signed bytes. For cURL, provide the test signature through `SIGNATURE` and save the exact signed bytes to `payload.json` without a trailing newline.

```bash
curl -X POST "http://localhost:8080/api/v1/transcoder/webhook" \
  -H "Content-Type: application/json" \
  -H "x-transcoder-signature: $SIGNATURE" \
  --data-binary @payload.json
```
