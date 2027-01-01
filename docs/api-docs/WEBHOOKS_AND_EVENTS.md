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

Post the exact JSON bytes signed with HMAC-SHA256 using the trimmed `TRANSCODER_WEBHOOK_SECRET` of at least 32 characters. Send the hexadecimal signature in `x-transcoder-signature` and set `Content-Type: application/json`. Echo the dispatch attempt even above three. Keep the signing secret and signed payload out of logs.

For new work, a trusted dispatcher must first stage the immutable inventory and expected result using [stagePublication](../../services/src/modules/transcoder/artifact.store.ts) under the matching processing attempt. Give the producer the assigned identity and result fields. The service has no public endpoint for registering inventory. Block external cutover until the dispatcher supports this protocol. The built-in worker publishes directly.

For a Node producer, serialize the staged result once and send the same string as the HTTP body.

```typescript
import { createHmac } from "node:crypto";

function signReceipt(receipt: object) {
  const secret = process.env.TRANSCODER_WEBHOOK_SECRET?.trim();
  if (!secret || secret.length < 32) throw new Error("Configure webhook secret");
  const body = JSON.stringify(receipt);
  const signature = createHmac("sha256", secret).update(body).digest("hex");
  return { body, headers: { "Content-Type": "application/json", "x-transcoder-signature": signature } };
}
```

### Request Payload (`TranscoderWebhookDto`)

This illustrates the shape. Substitute an actual staged receipt, including its digest, before signing.

```json
{
  "receiptVersion": 1,
  "videoId": "3fa85f64-5717-4562-b3fc-2c963f66afa6",
  "generationId": "a0b1c2d3-e4f5-4a6b-8c9d-0e1f2a3b4c5d",
  "inventorySha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  "masterKey": "videos/3fa85f64-5717-4562-b3fc-2c963f66afa6/a0b1c2d3-e4f5-4a6b-8c9d-0e1f2a3b4c5d/master.m3u8",
  "totalDuration": 120,
  "renditions": ["720p", "1080p"],
  "transcodedSize": 142606336,
  "attempt": 4,
  "status": "completed"
}
```

- Sort inventory by ascending case-sensitive relative path. Encode each entry as `[relative_path, size.toString(), sha256]` with a decimal byte-count string and lowercase hex digest. Compute lowercase SHA-256 over UTF-8 `JSON.stringify` of the ordered array of tuples. Include every playlist and segment. [Canonical implementation](../../services/src/modules/transcoder/artifact-inventory.ts).
- The stored result digest binds version, video, attempt, generation, master key, duration, rendition array in master order, total bytes and inventory hash. The signature also covers the outcome. A version 1 failure sends the same staged fields with `status` set to `failed`. Only failures may include `errorMessage`. The service stores a fixed failure summary.
- Legacy payloads omit all three receipt fields. Only an attempt marked by migration 0011 without an expected generation can use this path. Supply `videos/{videoId}/master.m3u8`. A legacy failure alone may omit the master or send an empty string. A contradictory explicit path is rejected. New claims clear the marker.

### Response

Read the body even for HTTP 200. A verified completion or matching completed replay returns `success: true`. If the response is lost, repeat the exact signed request. A registered failure, stale attempt, live worker, cleanup intent or conflicting result returns `success: false`. Recheck durable state before acting. The processing guard requires both owner and lease absent, or a lease expired by database time. With [guarded scheduling](../decisions/ADR-019-retry-scheduling.md), eligible signed failures also record terminal evidence.

Malformed payloads can return 400, invalid authentication 401, and unknown videos 404. Origin verification unavailable returns 503. Retry the same signed receipt with backoff. An existing object with contradictory bytes cannot be promoted. See [ADR-024](../decisions/ADR-024-artifact-publication.md) and [BUG-029](../bug-fixes/BUG-029-artifact-publication.md).

## 3. Testing Webhooks Locally via Swagger UI & cURL

Use an isolated test video and pre-staged receipt. Send the identical serialized payload and matching signature in Swagger UI or via cURL. Reformatting JSON changes the signed bytes. For cURL, provide the test signature through `SIGNATURE` and save the exact signed bytes to `payload.json` without a trailing newline.

```bash
curl -X POST "http://localhost:8080/api/v1/transcoder/webhook" \
  -H "Content-Type: application/json" \
  -H "x-transcoder-signature: $SIGNATURE" \
  --data-binary @payload.json
```
