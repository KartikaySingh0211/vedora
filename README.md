# Vedora — Video Infrastructure Platform

**Vedora** is an open-source, developer-first video infrastructure platform designed for ingesting, managing, and delivering video content at scale. Built with a modern TypeScript stack, it provides dual-layer authentication (Clerk JWTs & hashed API keys), multi-tier caching (in-memory LRU + Redis), atomic quota enforcement with PostgreSQL advisory locks, direct-to-cloud chunked ingestion via a standalone TypeScript SDK, RFC 8216 HLS manifest generation, an embeddable video player, and privacy-preserving segment telemetry.

[![Node.js](https://img.shields.io/badge/Node.js-20%2B%20%7C%2024-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![NestJS](https://img.shields.io/badge/NestJS-11.0-E0234E?logo=nestjs&logoColor=white)](https://nestjs.com)
[![Next.js](https://img.shields.io/badge/Next.js-16.3%20App%20Router-black?logo=next.js&logoColor=white)](https://nextjs.org)
[![React](https://img.shields.io/badge/React-19.2-61DAFB?logo=react&logoColor=black)](https://react.dev)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-Neon%20Serverless-4169E1?logo=postgresql&logoColor=white)](https://neon.tech)
[![Drizzle ORM](https://img.shields.io/badge/Drizzle_ORM-0.45-C5F74F?logo=drizzle&logoColor=black)](https://orm.drizzle.team)
[![Redis](https://img.shields.io/badge/Redis-7%20Alpine-DC382D?logo=redis&logoColor=white)](https://redis.io)
[![Unit & Integration Tests](https://img.shields.io/badge/Unit%20%26%20Integration-verification-blue)](#-testing--verification)
[![E2E Tests](https://img.shields.io/badge/Playwright%20E2E-6%20passing%20(3%20suites)-blue)](#-testing--verification)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

---

> [!NOTE]
> **Local Development Architecture**: Vedora is currently configured for local multi-service development (`http://localhost:8080`, `http://localhost:3001`, `http://localhost:3000`). There is no public hosted cloud deployment URL at this time. Follow the [Quick Start](#-quick-start) section to spin up the full platform locally with Docker Compose and npm.

---

## 💡 Why Vedora?

Building custom video streaming capabilities from scratch introduces several critical infrastructure hurdles:
- **Application Server Crashes**: Proxying multi-gigabyte video uploads through standard HTTP controllers saturates server memory and event loops.
- **Race Conditions & Quota Bypasses**: Simple database reads and writes (`SELECT` then `INSERT`) permit concurrent upload requests to exceed user storage limits.
- **HLS Complexity**: Authoring adaptive multi-bitrate HLS streams (master playlists, rendition ladders, variant playlists) requires specialized RFC 8216 compliance.
- **Custom Player Overhead**: Developing an embeddable HTML5 video player with adaptive bitrate selection, keyboard shortcuts, buffering recovery, responsive aspect ratios, and custom branding requires hundreds of lines of boilerplate.
- **Privacy-Preserving Metrics**: Ingesting high-frequency video playback heartbeats without storing raw PII or overwhelming the transactional database.

Vedora addresses these challenges with an integrated, developer-first platform: direct-to-cloud chunked presigned uploads, PostgreSQL advisory locks for quota reservations, asynchronous manifest generation, customizable embed players, and high-throughput batched telemetry.

---

## ⚡ Core Capabilities

1. **Direct-to-Cloud Ingestion, Cloudflare R2 & Background Queue**:
   Video files are sliced and uploaded directly to Cloudflare R2 using presigned multipart chunk URLs with bounded exponential backoff retries and `AbortSignal` cancellation. Dashboard uploads run inside a non-blocking right sidebar queue with real-time transfer telemetry (MB/s speed, ETA), allowing users to browse without interruption.

   To retry initialization, reuse `client.videos.init(metadata, { idempotencyKey })` with the same metadata. Save the original completion request securely before sending it. Follow the [SDK recovery guide](docs/api-docs/README.md#recovering-an-upload) for uncertain responses.
2. **Dual-Layer Authentication & Multi-Tier Caching**:
   `DualAuthGuard` validates either Clerk session JWTs (for dashboard users) or high-entropy API keys (`VDR_<32hex>_<secret>`). Keys are hashed with Argon2id; verification follows a 3-tier sequence (L1 local in-memory LRU, L2 Redis with HMAC-SHA256 digest keys, L3 Neon PostgreSQL).
3. **Atomic Quota Enforcement via PostgreSQL Advisory Locks**:
   PostgreSQL transaction-level advisory locks (`pg_advisory_xact_lock`) serialize concurrent upload requests per user, guaranteeing that active storage plus incoming reservations never exceed technical safeguard storage caps.
4. **Automatic Adaptive Rendition Ladder with Quality Ceilings**:
   Users select a maximum quality ceiling (360p, 480p, 720p, 1080p). Vedora automatically encodes all supported lower renditions down to 360p (e.g. 720p $\to$ 360p + 480p + 720p) with strict no-upscaling guarantees, generating RFC 8216 `master.m3u8` manifests and `.ts` media segments. Built-in `<VedoraPlayer />` and `<EmbedVideoModal />` provide adaptive bitrate streaming via `hls.js`.
5. **Privacy-Preserving Telemetry & Technical Ingestion Safeguards**:
   Playback heartbeat pings are pseudonymized using HMAC-SHA256, buffered in Redis, and asynchronously persisted to PostgreSQL in batched windows (`7d`, `30d`, `90d`). Vedora provides 100% open-source video infrastructure with configurable technical safeguards (10 GiB single-file limit, 500 GiB per-user storage capacity default controlled by `MAX_USER_STORAGE_CAP_BYTES`, 1080p for all users) with zero subscription fees, paid tiers, or proprietary billing lock-in.

---

## 🏗️ Architecture & Data Flow

```mermaid
flowchart TD
    subgraph Clients["Client Layer"]
        Dashboard["Next.js Dashboard<br/>(Port 3001)"]
        Landing["Next.js Landing<br/>(Port 3000)"]
        EmbedPlayer["Embed Video Player<br/>(HLS.js / HTML5)"]
        SDK["@vedora/sdk<br/>(TypeScript)"]
    end

    subgraph Docker["Containerized Services (Docker Compose)"]
        subgraph APIService["vedora-api Container (Port 8080)"]
            DualAuth["DualAuthGuard<br/>(Clerk JWT / API Key)"]
            QuotaLock["pg_advisory_xact_lock<br/>(Atomic Quotas)"]
            VideoService["Video & Playlist Engine"]
            TranscodeWorker["Transcoder Worker<br/>(FFmpeg 8 / FFprobe)"]
            TelemetryService["Analytics Ping Collector"]
            HealthCheck["Health Check<br/>(/api/v1/health)"]
        end

        subgraph RedisService["vedora-redis Container (Port 6379)"]
            RedisQueue["Redis 7 Queue<br/>• Transcode Jobs<br/>• Telemetry Buffer<br/>• API Key Cache"]
        end

        subgraph VolumeStorage["Persistent Docker Volumes"]
            LocalStorage["vedora_storage Volume<br/>• /app/storage_local/objects<br/>• Raw MP4 & HLS (.m3u8/.ts)"]
            RedisVol["redis_data Volume<br/>• /data (AOF Persistence)"]
        end
    end

    subgraph External["External Cloud & Persistence"]
        NeonDB[("Neon PostgreSQL<br/>(Drizzle ORM)")]
        LocalDB[("vedora-postgres<br/>(Optional local-db profile)")]
        R2[("Cloudflare R2<br/>(S3-Compatible Object Storage)")]
    end

    Clients -->|"HTTP / REST API"| APIService
    SDK -->|"1. /videos/init"| VideoService
    SDK -->|"2. Direct Multipart Chunks"| LocalStorage
    SDK -.->|"2. Direct Cloud Chunks"| R2
    SDK -->|"3. /videos/complete"| VideoService

    VideoService --> QuotaLock
    QuotaLock -->|Commit video and upload intent| NeonDB
    VideoService -->|Verify bytes and commit completion| NeonDB

    VideoService -->|"Dispatch after commit"| RedisQueue
    RedisQueue -->|"Dequeue Job"| TranscodeWorker
    TranscodeWorker -->|"Generate HLS (.m3u8 & .ts)"| LocalStorage
    TranscodeWorker -->|"Stage inventory and publish verified pointer"| NeonDB
    TranscodeWorker -.->|"Segments, variants, master"| PrivateHLS[Private HLS origin]

    TelemetryService -->|"Buffered Pings"| RedisQueue
    RedisQueue -.->|"Batched Write"| NeonDB

    EmbedPlayer -->|"HLS and byte ranges"| Gateway[Publication gateway]
    Gateway -->|"Check pointer and inventory"| NeonDB
    Gateway -->|"Verify generation bytes"| PrivateHLS
    EmbedPlayer -.->|"Legacy playback"| R2
    RedisService --- RedisVol
    APIService --- LocalStorage
    NeonDB -.- LocalDB
```

---

## 🎬 Demo Videos

Experience Vedora's end-to-end video pipeline through recorded walkthroughs demonstrating live workflow execution:

### 1. Application Walkthrough
- 🎥 **Video File**: [Watch Application Walkthrough](docs/assets/demo/main-walkthrough.mp4)
- **Workflow Highlights**: Complete operational walkthrough of the Vedora web application. Demonstrates dashboard navigation, API key provisioning, drag-and-drop video ingestion, simultaneous non-blocking uploads in the active sidebar queue, real-time transfer telemetry (MB/s throughput and ETA), Redis-backed background transcode progress, responsive adaptive HLS video playback in `<VedoraPlayer />` with resolution switching (360p to 1080p), browser DevTools network inspection of `.m3u8` manifests and `.ts` transport stream segments, and custom player branding controls.

### 2. Cloudflare R2 Storage Walkthrough
- 🎥 **Video File**: [Watch Cloudflare R2 Walkthrough](docs/assets/demo/R2.mp4)
- **Historical storage layout**. New outputs use [private generations](docs/decisions/ADR-024-artifact-publication.md). This recording demonstrates the physical Cloudflare R2 S3-compatible object storage layout. Shows the separation between the raw master ingestion zone (`raw/<videoId>.<ext>`) and the transcoded output directory structure (`videos/<videoId>/`), including the multivariant `master.m3u8` playlist, variant resolution folders (`360p/`, `480p/`, `720p/`, `1080p/`), rendition-specific `index.m3u8` playlists, and uniform 4-second MPEG-2 Transport Stream media chunks (`segment_000.ts`).

---

## 📸 Screenshots & Visual Evidence

### Embed Video Player Modal
Full-featured interactive video player modal with responsive (16:9) and fixed pixel aspect ratios, live HLS/MP4 preview, custom brand watermark, player theme colors, and instant iframe embed code generation:

![Vedora Embed Player Modal](docs/assets/screenshots/embed-player-modal.png)

### Video Management Dashboard
User video library displaying lifecycle status badges (`uploading`, `uploaded`, `processing`, `ready`, `failed`), multi-resolution encoding presets (720p/1080p), playlist filtering, size/duration metrics, and direct embed code extraction:

![Vedora Video Management Dashboard](docs/assets/screenshots/my-videos-dashboard.png)

### Background Transcoding Execution Logs
Visual evidence of the background video-processing worker executing in real time: Redis transcode job dequeuing, media probing via FFprobe, adaptive H.264/AAC rendition ladder generation (360p to 1080p with strict no-upscaling guards), multivariant RFC 8216 master manifest assembly, and Cloudflare R2 artifact upload:

![Vedora Background Transcoding Logs](docs/assets/screenshots/transcoding-logs.png)
*Figure: Terminal logs from the Vedora background transcode worker verifying Redis job claiming, FFprobe media metadata analysis, multi-resolution HLS packaging, and Cloudflare R2 storage upload.*

### Interface Walkthrough Checklist
| View | Route | Implemented & Verified Capabilities |
| :--- | :--- | :--- |
| **API Keys Management** | `/` (Dashboard Root) | Argon2id key generation, one-time reveal modal, 5-minute cooldown regeneration, revocation |
| **Playlists Management** | `/playlists` | Playlist creation, user-scoped limit checks (10 max), atomic video count increments |
| **Direct Upload Studio** | `/uploads` | Drag-and-drop ingestion, quality ceiling selector (360p-1080p), persistent right sidebar queue with real-time speed & ETA |
| **Video Library** | `/my-videos` | Real-time TanStack Query cache, grid/table view, lifecycle badges, embed code modal launcher |
| **Embeddable Player** | `/embed/[videoid]` | Standalone viewport playback, HLS.js adaptive streaming, speed selector, PiP, keyboard shortcuts |
| **Custom Player Settings**| `/player` | Primary color picker, control bar styling, watermark position/opacity slider, UI control toggles |
| **Playback Analytics** | `/analytics` | Views, watch minutes, unique viewers, retention curve, device/browser distribution via Recharts |
| **Open-Source Safeguards** | `/settings` | Technical safeguard settings, active storage capacity metrics, 1080p encoding safeguard display |

> 🎬 **Complete Visual Walkthrough Gallery**: Detailed visual evidence spanning direct client uploads, Cloudflare R2 bucket objects (`raw/` & `videos/`), multi-resolution `.m3u8` manifests, and MPEG-TS media segments is documented in [docs/assets/demo/README.md](docs/assets/demo/README.md).

---

## 🚀 Quick Start

### Option A: Docker Compose (Recommended & Fully Reproducible)

The fastest and most reproducible way to run Vedora is using Docker Compose. The containerized stack bundles the NestJS API gateway, background transcoder worker, system FFmpeg/FFprobe binaries, and Redis 7 into a hardened multi-stage Alpine runner.

```bash
# 1. Clone repository and navigate to root
git clone https://github.com/KartikaySingh0211/vedora.git
cd vedora

# 2. Configure environment variables
cp .env.example .env
# Set DATABASE_URL to your Neon PostgreSQL connection string (or use the offline local-db profile below)

# 3. Build and launch the containerized stack (API + FFmpeg Transcoder + Redis 7)
docker compose up -d --build

# 4. Apply database schema migrations inside the running API container
docker compose exec api npm run db:migrate

# 5. Verify stack health and API accessibility
curl http://localhost:8080/api/v1/health
# Output: {"status":"ok","dependencies":{"database":"up","redis":"up"}}
```

> [!NOTE]
> **Database Architecture**: Vedora uses `@neondatabase/serverless` with WebSocket connection pooling. A remote Neon Serverless PostgreSQL instance is the primary and recommended database. The containerized `local-db` profile (`docker compose --profile local-db up -d`) provides a standard PostgreSQL 16 instance for external TCP database tools and schema inspection.

---

### Option B: Bare-Metal Node.js Development

For local frontend or backend feature development without containerizing the Node processes:

#### 1. Prerequisites
- **Node.js**: `v20.x` or `v24.x` (LTS recommended)
- **Docker Desktop**: For running Redis 7 (`docker compose up -d redis`)
- **FFmpeg**: System `ffmpeg` and `ffprobe` in your `PATH` (or `@ffmpeg-installer`)
- **PostgreSQL Database**: Neon serverless connection string (or local PostgreSQL 16+)
- **Clerk Authentication**: Free Clerk account with Publishable & Secret keys

#### 2. Workspace Installation
Install dependencies in each workspace:

```bash
# Backend services
cd services
npm install

# TypeScript SDK
cd ../sdks/vedora-sdk
npm install
npm run build

# Dashboard application
cd ../../apps/main-dashboard
npm install

# Landing page
cd ../landing-page
npm install
```

#### 3. Environment Configuration
```bash
cp services/.env.example services/.env
cp apps/main-dashboard/.env.example apps/main-dashboard/.env
cp apps/landing-page/.env.example apps/landing-page/.env
```

#### 4. Run Applications Locally
```bash
# Terminal 1: Distributed Cache & Queue
docker compose up -d redis

# Terminal 2: Apply Migrations & Run Backend API (port 8080)
cd services
npm run db:migrate
npm run start:dev

# Terminal 3: Main Dashboard (port 3001)
cd apps/main-dashboard
npm run dev -- -p 3001

# Terminal 4: Marketing Landing Page (port 3000)
cd apps/landing-page
npm run dev -- -p 3000
```

### 📖 Interactive API Documentation (Swagger)
Once the backend is running (via Docker or Node), open the interactive Swagger UI:
- **Swagger UI**: [http://localhost:8080/api/docs](http://localhost:8080/api/docs)
- **OpenAPI 3.0 Spec**: Statically exported at [`docs/openapi.json`](docs/openapi.json)

---

## 🧪 Testing & Verification

Run tests, typechecks, and builds across all workspaces:

```bash
# 1. Backend test suite (392 tests in 26 suites)
cd services
npm test

# 2. Backend TypeScript compilation
npm run build

# 3. TypeScript SDK test suite (13 tests across 6 suites)
cd ../sdks/vedora-sdk
npm test

# 4. Main dashboard Playwright E2E test suite (6 tests across 3 suites)
cd ../../apps/main-dashboard
npm run test:e2e

# 5. Main dashboard typecheck & build
npx tsc --noEmit
npm run build

# 6. Landing page typecheck & build
cd ../landing-page
npm run build
```

---

## 🏛️ Technical Architecture & Engineering Decisions

Vedora's design decisions are documented as formalized **Architecture Decision Records (ADRs)** in [`docs/decisions/`](docs/decisions/):

| Record | Focus | Core Problem & Engineering Trade-Off |
| :--- | :--- | :--- |
| **[ADR-001](docs/decisions/ADR-001-api-key-security-and-caching.md)** | API Key Security & Multi-Tier Caching | Plaintext keys cannot be stored in database or Redis. Solved via Argon2id database hashes + HMAC-SHA256 derived cache keys across a 3-tier cache (L1 LRU, L2 Redis, L3 DB). |
| **[ADR-002](docs/decisions/ADR-002-dual-authentication-guard.md)** | Dual-Authentication Guard | Unifies Clerk browser session JWTs and machine-to-machine API keys into a single `DualAuthGuard` attaching a normalized `req.user`. |
| **[ADR-003](docs/decisions/ADR-003-debounced-last-used-tracking.md)** | Debounced Activity Tracking | Updating `last_used_at` on every request creates write amplification. Solved with a 60-second Redis debounce filter before writing to PostgreSQL. |
| **[ADR-004](docs/decisions/ADR-004-database-quota-concurrency.md)** | Concurrency-Safe Quota Enforcement | Prevents concurrent upload races via PostgreSQL transaction-level advisory locks (`pg_advisory_xact_lock(hashtext(userId))`). |
| **[ADR-005](docs/decisions/ADR-005-video-storage-token-proxy.md)** | Storage Token Proxy & Telemetry | Decouples cloud storage credentials from client devices using short-lived presigned upload authorizations. |
| **[ADR-006](docs/decisions/ADR-006-plan-based-quotas-and-direct-uploads.md)** | Plan-Based Storage Quotas | Accounts for both raw video sizes and projected transcoding output before issuing upload authorization. |
| **[ADR-007](docs/decisions/ADR-007-vedora-upload-sdk-architecture.md)** | Standalone TypeScript SDK | Custom `@vedora/sdk` client handling chunking, upload progress calculation, exponential backoff retries, and `AbortSignal` cancellation. |
| **[ADR-008](docs/decisions/ADR-008-hls-transcoding-and-rendition-ladder.md)** | Asynchronous HLS Transcoding | Multi-rendition adaptive streaming ladder (360p to 1080p), RFC 8216 master playlist generation, and HMAC webhook verification. |
| **[ADR-009](docs/decisions/ADR-009-segment-level-analytics-and-pseudonymous-telemetry.md)** | Playback Telemetry Ingestion | Ingests 10-second segment heartbeat pings, pseudonymizes client IP with HMAC-SHA256, buffers in Redis, and batches into PostgreSQL. |
| **[ADR-010](docs/decisions/ADR-010-subscription-billing-and-usage-accounting.md)** | Open-Source Safeguards & De-Monetization | Completely removed proprietary Stripe billing and paid tiers in favor of 100% open-source architecture with technical ingestion safeguards (10 GiB single file, 500 GiB user capacity, 1080p open to all). |
| **[ADR-011](docs/decisions/ADR-011-safe-modularity-and-frontend-reusability.md)** | Frontend Reusability & Embed Player | Encapsulates video streaming into a reusable `<VedoraPlayer />` and `<EmbedVideoModal />` with HLS.js adaptive streaming and native HTML5 fallback. |
| **[ADR-012](docs/decisions/ADR-012-worker-process-decoupling.md)** | Headless Worker Decoupling & Database Fencing | Separates ingestion and worker roles and introduces attempt checks, durable queue options and child process termination. |
| **[ADR-013](docs/decisions/ADR-013-transcode-dispatch.md)** | Confirmed dispatch | Manual processing checks ownership and delivery. Clients must handle [404, 409 and 503](docs/api-docs/README.md#manual-dispatch-outcomes). |
| **[ADR-014](docs/decisions/ADR-014-job-cycle.md)** | Transcode identity and upload serialization | Manual retries advance execution identity. Before activation, [preflight migration 0007](docs/decisions/ADR-014-job-cycle.md#rollout) and verify callback producers echo attempts above three. |
| **[ADR-015](docs/decisions/ADR-015-lease-ownership.md)** | Worker ownership and signed results | Verify exact job IDs and account for lease expiry. See [BUG-020](docs/bug-fixes/BUG-020-lease-ownership.md). |
| **[ADR-016](docs/decisions/ADR-016-dispatch-recovery.md)** | Interrupted dispatch recovery | Match exact deliveries, replay guarded reservations and use stored media fields. |
| **[ADR-017](docs/decisions/ADR-017-transcode-failure-policy.md)** | Transcode failure classification | Preserve structured causes and limit diagnostics. Retry timing remains a preview. |
| **[ADR-018](docs/decisions/ADR-018-retry-storage.md)** | Retry storage | Apply migration 0008 before deploying this revision. |
| **[ADR-020](docs/decisions/ADR-020-dlq-operations.md)** | [Dead-letter review](docs/v2/transcode-dlq-runbook.md) | Leave `TRANSCODE_DLQ_PURGE_ENABLED` unset pending rollout approval. Only owners can request individual retries. |
| **[ADR-021](docs/decisions/ADR-021-lifecycle-ci.md)** | [Lifecycle verification](docs/bug-fixes/BUG-026-lifecycle-ci.md) | CI checks all 92 integration cases on disposable PostgreSQL and Redis. See [rollout checks](docs/v2/transcode-dlq-runbook.md#rollout-checks). |
| **[ADR-022](docs/decisions/ADR-022-durable-evidence.md)** | [Upload and artifact evidence](docs/bug-fixes/BUG-027-claim-clock.md) | Migration 0009 supplies five tables for staged recovery work. |
| **[ADR-023](docs/decisions/ADR-023-recoverable-uploads.md)** | [Recoverable uploads](docs/bug-fixes/BUG-028-recoverable-uploads.md) | Migration 0010 records completion receipts. Exact retries reconcile the pinned object before publication. |
| **[ADR-024](docs/decisions/ADR-024-artifact-publication.md)** | [Verified HLS publication](docs/bug-fixes/BUG-029-artifact-publication.md) | Each execution stages a separate inventory. The gateway serves only the published generation and verifies its bytes. |
| **[ADR-025](docs/decisions/ADR-025-quota-deletion.md)** | [Quota and deletion](docs/bug-fixes/BUG-030-quota-deletion.md) | Retry rechecks capacity. Video deletion releases active quota, adjusts confirmed membership and records evidence for later storage cleanup. |
| **[ADR-019](docs/decisions/ADR-019-retry-scheduling.md)** | Guarded retries | Leave `TRANSCODE_RETRY_ENABLED` unset pending rollout approval. [Owner retry](docs/api-docs/README.md) requires a usable source mapping. |

---

## 📚 Engineering Documentation & Ledgers

- 📖 **[Master Engineering Log & Ledger (`docs/ENGINEERING_LOG.md`)](docs/ENGINEERING_LOG.md)**: Full chronological ledger documenting every implementation run, exact changes, design rationale, and test verification results.
- 📐 **[System Design & Architecture Document (`docs/ARCHITECTURE_AND_SYSTEM_DESIGN.md`)](docs/ARCHITECTURE_AND_SYSTEM_DESIGN.md)**: Deep architectural blueprints, threat modeling, multi-tier caching sequences, and telemetry engines.
- ⚡ **[Empirical Performance Benchmarks (`docs/BENCHMARKS.md`)](docs/BENCHMARKS.md)**: Real FFmpeg transcoding throughput, real-time speed factors (1.15x–8.94x), and HLS packaging measurements on physical hardware.
- 🎬 **[End-to-End Walkthrough Demonstration (`docs/assets/demo/README.md`)](docs/assets/demo/README.md)**: Complete lifecycle walkthrough and demonstration guide featuring the [Application Walkthrough Video](docs/assets/demo/main-walkthrough.mp4), [Cloudflare R2 Storage Walkthrough Video](docs/assets/demo/R2.mp4), and [Background Transcoding Logs](docs/assets/screenshots/transcoding-logs.png).
- 🚀 **[Swagger / OpenAPI 3.0 API Documentation (`docs/api-docs/README.md`)](docs/api-docs/README.md)**: Comprehensive developer API reference, Swagger UI configuration, DTO schemas, dual authentication, webhooks, and client generation.
- 🌐 **[Raw OpenAPI 3.0 Specification (`docs/openapi.json`)](docs/openapi.json)**: Fully typed, machine-readable OpenAPI 3.0 specification for Postman, Insomnia, and SDK code generation.
- 🛠️ **[Bug Fixes & Incident Ledger (`docs/bug-fixes/README.md`)](docs/bug-fixes/README.md)**: Immutable record of incidents, root-cause analyses, and resolutions (BUG-001 through BUG-017).

---

## 🛡️ Security Best Practices Implemented

1. **Zero Plaintext Storage**: Plaintext API keys (`VDR_<hex>_<secret>`) are returned exactly once upon creation. Only Argon2id hashes are stored in PostgreSQL.
2. **Dedicated HMAC Digest Cache Keys**: Plaintext keys are never stored in Redis. Only HMAC-SHA256 digests derived with server-side secrets are used for cache validation.
3. **Prompt Cache Invalidation**: Revoking or regenerating an API key invalidates both Level 1 (LRU) and Level 2 (Redis) cache entries immediately and guards against concurrent rehydration.
4. **Server-Side Quotas**: Quotas (e.g., 10 playlists per user, configurable per-user storage capacity default of 500 GiB controlled by `MAX_USER_STORAGE_CAP_BYTES` rather than a global instance limit) are enforced in PostgreSQL transactions using advisory locks, preventing quota bypasses from concurrent race conditions.
5. **Privacy-Preserving Telemetry**: Raw IP addresses are never persisted in analytics records; pseudonymized HMAC hashes are generated with server-side secrets.
6. **Cryptographic Webhook Signatures**: Transcoding completion webhooks require verified HMAC-SHA256 signatures before executing state transitions.
7. **Server-Authoritative Technical Safeguards**: Ingestion safeguards enforce 10 GiB single-file limits and 500 GiB per-user storage capacity defaults (configurable via `MAX_USER_STORAGE_CAP_BYTES`) with atomic PostgreSQL advisory locks; 1080p encoding is available to all users.
8. **Resilient Queue Processing & Crash Recovery**: Workers move jobs atomically into a processing list, renew locks and reconcile interrupted handoffs. [BUG-021](docs/bug-fixes/BUG-021-dispatch-recovery.md) explains how to verify recovery with PostgreSQL and Redis.

---

## ⚠️ Known Limitations & Active Fallbacks

To maintain complete technical transparency:
1. **Storage Ingestion & Multi-Provider Architecture**:
   New sessions use Cloudflare R2 when configured or local storage under `services/storage_local/`. Existing sessions stay pinned to their backend and bucket. Apply migrations through [0012](docs/decisions/ADR-025-quota-deletion.md#deployment-and-rollback) and expose `ETag` in bucket CORS before enabling uploads. See [rollout and recovery](docs/decisions/ADR-023-recoverable-uploads.md#deployment-and-incident-response).

   For generation playback configure the backend `NEXT_PUBLIC_API_URL` including `/api/v1`. Local workers and readers need a shared persistent filesystem. R2 writers require a separate `R2_ARTIFACT_BUCKET`. Verify private access before setting `R2_ARTIFACT_BUCKET_PRIVATE=true`. Follow [the rollout checklist](docs/decisions/ADR-024-artifact-publication.md#deployment-and-rollback).
2. **Real FFmpeg Transcoding Worker**:
   The background transcode worker executes real FFmpeg and FFprobe binary pipelines (probed stream topology, upscaling prevention, H.264/AAC encoding, and RFC 8216 HLS master and variant playlist generation with playable `.ts` segments). Full technical documentation and verification logs are maintained in [docs/FFmpeg/README.md](docs/FFmpeg/README.md). Dedicated distributed GPU fleets remain on the roadmap for multi-node deployments.
3. **Deployment Hosting**:
   The platform is currently optimized for local multi-service development. A hosted public production deployment is part of the roadmap.

---

## 🗺️ Roadmap

- [x] **Cloudflare R2 Native Storage Driver**: Native S3-compatible driver support with 0 egress fees.
- [ ] **Distributed FFmpeg Worker Fleet**: Containerized GPU-accelerated video encoding worker pool.
- [ ] **Team & Organization RBAC**: Multi-tenant team workspaces with granular permission tiers.
- [x] **Automated CI/CD Pipeline**: GitHub Actions CI workflow for test suites, SDK verification, and frontend production builds.

---

## 📄 License

This project is licensed under the [MIT License](LICENSE).
