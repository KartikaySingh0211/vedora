import {
  buildInventory,
  dependencyOrder,
  verifyAsset,
  validateGraph,
  type Receipt,
} from './artifact-inventory';
import {
  callbackIdentity,
  loadPublication,
  stagePublication,
  publishGeneration,
} from './artifact.store';
import {
  TranscodeFailure,
  classifyFailure,
  failureSummary,
} from './retry-policy';
import {
  commitFailure,
  purgeExpiredEvidence,
  recordQuarantine,
} from './retry-store';
import {
  BadRequestException,
  ConflictException,
  ServiceUnavailableException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
  Optional,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  and,
  eq,
  getTableColumns,
  gt,
  isNull,
  lte,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { DRIZZLE_DB } from '../../database/database.module';
import type { DrizzleDb } from '../../database/database.module';
import * as schema from '../../database/schema';
import { RedisService } from '../../infra/redis/redis.service';
import { StorageService } from '../../infra/storage/storage.service';
import {
  callbackGuard,
  claimGuard,
  deadlineGuard,
  dispatchId,
  retryEnabled,
  parseDelivery,
  replayGuard,
  leaseExpiry,
  MAX_ATTEMPT,
  recoveryAttempt,
  recoveryGuard,
  type RecoverySnapshot,
  terminalFields,
  workerGuard,
} from './job-lifecycle';
import { TranscodeJobData } from './dto/transcode-job.dto';
import {
  legacyFailureWithoutMaster,
  TranscoderWebhookDto,
} from './dto/transcoder-webhook.dto';
import {
  FfmpegService,
  STANDARD_RENDITION_LADDER,
  ADAPTIVE_LADDER_CEILINGS,
  RESOLUTION_RANKS,
} from './ffmpeg.service';
import { CACHE_KEYS } from '../../common/cache-keys';

export interface RenditionConfig {
  name: string;
  width: number;
  height: number;
  videoBitrateKbps: number;
  audioBitrateKbps: number;
  fps: number;
  segmentDurationSec: number;
}

export const RENDITION_LADDER: Record<string, RenditionConfig> =
  STANDARD_RENDITION_LADDER;

export const QUEUE_KEY = 'vedora:transcode:queue';
export const PROCESSING_QUEUE_KEY = 'vedora:transcode:processing';

// A dispatched video ID comes from a PostgreSQL UUID. Reject arbitrary
// strings before they can reach lock names, filesystem paths or log messages.
const videoUuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

// Version the observation, including sub-millisecond timestamp changes that
// would be lost if a JS Date were bound back into a predicate.
const recoveryColumns = {
  ...getTableColumns(schema.videos),
  revision: sql<string>`xmin::text`,
};
type RecoveryRow = typeof schema.videos.$inferSelect & { revision: string };

@Injectable()
export class TranscoderService implements OnModuleInit {
  private readonly logger = new Logger(TranscoderService.name);
  private isProcessing = false;
  private isShuttingDown = false;
  private activeVideoId: string | null = null;

  constructor(
    @Inject(DRIZZLE_DB)
    private readonly db: DrizzleDb,
    private readonly redisService: RedisService,
    private readonly storageService: StorageService,
    private readonly configService: ConfigService,
    private readonly ffmpegService: FfmpegService,
  ) {}

  async onModuleInit(): Promise<void> {
    this.validateWebhookConfig();
    try {
      await this.recoverStuckJobs();
    } catch (err: unknown) {
      this.logger.warn(`Could not run startup recovery of stuck jobs`);
    }
  }

  validateWebhookConfig(): void {
    const webhookSecret = this.configService.get<string>(
      'transcoder.webhookSecret',
    );
    const trimmed = webhookSecret?.trim();
    if (!trimmed || trimmed.length < 32) {
      const errorMsg =
        'TRANSCODER_WEBHOOK_SECRET is required and must be at least 32 characters long. Application cannot start safely without a configured webhook secret.';
      this.logger.error(errorMsg);
      throw new Error(errorMsg);
    }
  }

  /**
   * Gracefully shuts down the transcoder service and awaits active process termination.
   * Fully idempotent: duplicate signals will safely no-op.
   */
  async shutdown(signal?: string): Promise<void> {
    if (this.isShuttingDown) {
      return;
    }
    this.isShuttingDown = true;
    this.logger.log(
      `TranscoderService shutting down (${signal || 'SIGTERM'}). Ceasing queue polling.`,
    );
    if (this.activeVideoId) {
      this.logger.log(
        `Awaiting termination of active FFmpeg process for video ${this.activeVideoId}...`,
      );
      await this.ffmpegService.terminateActiveProcess(
        this.activeVideoId,
        10000,
      );
    }
  }

  // RedisService resolves to zero on disconnect and on command failure.
  private async pushJob(payload: string): Promise<void> {
    const length = await this.redisService.rpush(QUEUE_KEY, payload);
    if (!Number.isInteger(length) || length <= 0) {
      throw new TranscodeFailure(
        'publication',
        'Redis did not confirm transcode delivery',
      );
    }
  }

  private async hasDispatch(videoId: string, attempt: number, jobId: string) {
    const entries = await this.redisService.lrange(QUEUE_KEY, 0, -1);
    return entries.some((raw) => {
      const job = parseDelivery(raw);
      return (
        job?.videoId === videoId &&
        job.attempt === attempt &&
        job.jobId === jobId
      );
    });
  }

  async enqueueManualTranscode(videoId: string, userId: string): Promise<void> {
    const loadVideo = async () => {
      const [video] = await this.db
        .select()
        .from(schema.videos)
        .where(
          and(eq(schema.videos.id, videoId), eq(schema.videos.user_id, userId)),
        )
        .limit(1);
      if (!video || video.user_id !== userId) {
        throw new NotFoundException('Video not found');
      }
      if (video.status !== 'uploaded' || !video.storage_key) {
        throw new ConflictException('Video is not eligible for dispatch');
      }
      return { ...video, storage_key: video.storage_key };
    };

    let video = await loadVideo();
    if (video.enqueue_state === 'pending') {
      const outcome = await this.dispatch({
        videoId: video.id,
        userId,
        storageKey: video.storage_key,
        bucketId: video.bucket_id ?? undefined,
        resolutions: video.resolutions,
        title: video.title,
        slug: video.slug,
        duration: video.duration,
        attempt: video.attempt || 1,
      });
      if (outcome === 'queued') return;
      if (outcome === 'unavailable') {
        throw new ServiceUnavailableException('Queue delivery unconfirmed');
      }
      // A concurrent reservation may have won. Classify the current row.
      video = await loadVideo();
    }

    if (video.enqueue_state !== 'enqueued' || !video.active_job_id) {
      throw new ConflictException('Video is not eligible for dispatch');
    }
    try {
      if (await this.hasDispatch(video.id, video.attempt, video.active_job_id))
        return;
    } catch {
      // A reservation alone cannot prove queue delivery.
    }
    throw new ServiceUnavailableException('Queue delivery unconfirmed');
  }

  async enqueueTranscodeJob(jobData: TranscodeJobData): Promise<boolean> {
    return (await this.dispatch(jobData)) === 'queued';
  }

  private async dispatch(
    jobData: TranscodeJobData,
    scheduledOnly = false,
  ): Promise<'queued' | 'unavailable' | 'unclaimed'> {
    const targetAttempt = jobData.attempt ?? jobData.attempts ?? 1;
    const stableJobId = dispatchId(jobData.videoId, targetAttempt);

    this.logger.log(
      `Enqueueing transcoding job ${stableJobId} for video ${jobData.videoId} (resolutions: ${jobData.resolutions.join(', ')})`,
    );

    // Only the sweeper may redeliver stale reservations.
    const [claimed] = await this.db
      .update(schema.videos)
      .set({
        enqueue_state: 'enqueued',
        active_job_id: stableJobId,
        attempt: targetAttempt,
        retry_at: null,
        // Legacy pending rows may still have zero for both counters.
        ...(targetAttempt === 1 ? { cycle_attempt: 1 } : {}),
        enqueued_at: sql`clock_timestamp()`,
        updated_at: sql`clock_timestamp()`,
      })
      .where(
        and(
          eq(schema.videos.id, jobData.videoId),
          eq(schema.videos.user_id, jobData.userId),
          eq(schema.videos.status, 'uploaded'),
          eq(schema.videos.enqueue_state, 'pending'),
          isNull(schema.videos.active_job_id),
          isNull(schema.videos.heartbeat_lease),
          deadlineGuard(scheduledOnly),
          eq(schema.videos.storage_key, jobData.storageKey),
          or(
            eq(schema.videos.attempt, targetAttempt),
            targetAttempt === 1 ? eq(schema.videos.attempt, 0) : undefined,
          ),
        ),
      )
      .returning({ id: schema.videos.id, attempt: schema.videos.attempt });

    if (!claimed) {
      this.logger.warn(
        `Dispatch reservation declined for video ${jobData.videoId}.`,
      );
      return 'unclaimed';
    }

    const payload = JSON.stringify({
      ...jobData,
      jobId: stableJobId,
      attempt: targetAttempt,
    });

    try {
      await this.pushJob(payload);
      this.logger.log(
        `Enqueued transcode job ${stableJobId} for video ${jobData.videoId}`,
      );
    } catch {
      this.logger.error(
        `Queue delivery unconfirmed for video ${jobData.videoId}. Attempting to restore pending state.`,
      );
      try {
        await this.db
          .update(schema.videos)
          .set({
            enqueue_state: 'pending',
            active_job_id: null,
            updated_at: sql`clock_timestamp()`,
          })
          .where(
            and(
              eq(schema.videos.id, jobData.videoId),
              eq(schema.videos.status, 'uploaded'),
              eq(schema.videos.enqueue_state, 'enqueued'),
              eq(schema.videos.attempt, targetAttempt),
              eq(schema.videos.active_job_id, stableJobId),
            ),
          );
      } catch {
        // An unconfirmed rollback can still be reconciled from the reservation.
        this.logger.error(
          `Dispatch compensation failed for video ${jobData.videoId}. Reconciliation required.`,
        );
      }
      return 'unavailable';
    }

    const appRole = process.env.APP_ROLE || 'monolith';
    if (appRole !== 'api') {
      setImmediate(() => {
        this.processNextJob().catch((err: unknown) => {
          const msg = failureSummary(err);
          this.logger.error(`Error in async job execution: ${msg}`);
        });
      });
    }

    return 'queued';
  }

  async purgeExpiredEvidence() {
    if (this.isShuttingDown) return { resolved: 0, quarantine: 0 };
    return purgeExpiredEvidence(this.db);
  }

  private async retireMalformed(raw: string) {
    if (retryEnabled()) {
      // RPOPLPUSH already moved the copy. Both worker and recovery observe
      // the same processing source, even if the first LREM was inconclusive.
      // A duplicate insert also confirms durable evidence. A rejected commit
      // must reach the caller's handoff guard without acknowledging Redis.
      await this.db.transaction((tx) => recordQuarantine(tx, 'processing', raw));
    }
    const removed = await this.redisService.lrem(PROCESSING_QUEUE_KEY, 1, raw);
    if (!removed) this.logger.warn('Malformed delivery removal unconfirmed.');
  }

  /**
   * Pick up and process queued transcoding jobs with bounded concurrency and at-least-once delivery.
   * Atomically claims job from QUEUE_KEY to PROCESSING_QUEUE_KEY via RPOPLPUSH.
   */
  async processNextJob(): Promise<boolean> {
    if (this.isProcessing || this.isShuttingDown) {
      return false;
    }

    // Reserve the local polling slot before the first await. A Redis or DB
    // exception must neither acknowledge an uncertain move nor wedge polling.
    this.isProcessing = true;
    let moved = false;
    try {
      const raw = await this.redisService.rpoplpush(
        QUEUE_KEY,
        PROCESSING_QUEUE_KEY,
      );
      if (raw == null) return false;
      moved = true;
      const job = parseDelivery(raw, retryEnabled());
      if (!job || (retryEnabled() && !videoUuid.test(job.videoId))) {
        await this.retireMalformed(raw);
        return false;
      }
      // A legacy hint is useful only to reconciliation. Never claim it.
      if (!job.jobId) return false;
      if (this.isShuttingDown) return false; // recover the in-flight copy
      this.activeVideoId = job.videoId;
      let released = false;
      let terminal = false;
      try {
        await this.executeTranscoding(
          job,
          () => {
            released = true;
          },
          () => {
            terminal = true;
          },
        );
      } catch (err: unknown) {
        this.logger.warn(
          `Transcode interrupted for video ${job.videoId}: ${failureSummary(err)}`,
        );
      }
      // Only a durable result or confirmed handoff may retire this copy.
      // On an ambiguous claim or failed write the sweeper rechecks the row.
      if (released) await this.pushJob(raw);
      if (terminal || released)
        await this.redisService.lrem(PROCESSING_QUEUE_KEY, 1, raw);
      return true;
    } catch {
      this.logger.warn(
        'Queue handoff unconfirmed. Retaining any processing entry.',
      );
      return this.activeVideoId !== null;
    } finally {
      this.activeVideoId = null;
      this.isProcessing = false;
      if (moved && !this.isShuttingDown) {
        try {
          if ((await this.redisService.llen(QUEUE_KEY)) > 0)
            setImmediate(() => {
              void this.processNextJob();
            });
        } catch {
          this.logger.warn('Queue depth unavailable. Waiting for next poll.');
        }
      }
    }
  }

  /**
   * Execute transcoding and HLS generation for authorized resolutions.
   * Performs real FFmpeg probing, rendition filtering (no upscaling), H.264/AAC encoding,
   * segment writing, and atomic database lifecycle transitions with database fencing.
   */
  async executeTranscoding(
    jobData: TranscodeJobData,
    onReleased?: () => void,
    onTerminal?: () => void,
  ): Promise<void> {
    const { videoId } = jobData;
    const targetAttempt = jobData.attempt ?? jobData.attempts;
    if (
      !targetAttempt ||
      !Number.isInteger(targetAttempt) ||
      targetAttempt < 1 ||
      targetAttempt > MAX_ATTEMPT ||
      jobData.jobId !== dispatchId(videoId, targetAttempt)
    ) {
      this.logger.warn(
        `Invalid dispatch identity for video ${videoId}. Skipping.`,
      );
      return;
    }

    // 1. Distributed lock with ownership token to prevent duplicate worker execution
    const lockKey = CACHE_KEYS.transcodeLock(videoId);
    const lockToken = crypto.randomUUID();
    const acquired = await this.redisService.setnxWithExpiry(
      lockKey,
      lockToken,
      600,
    );
    if (!acquired && this.redisService.isHealthy()) {
      this.logger.warn(
        `Transcoding job for video ${videoId} is already running in another worker. Skipping.`,
      );
      return;
    }

    let isLockValid = true;
    let renewalTimer: NodeJS.Timeout | null = null;
    let executing = false;
    let committingReady = false;
    const jobDir = path.join(os.tmpdir(), 'vedora-jobs', crypto.randomUUID());
    let cleanupNeeded = false;

    try {
      // Database Fencing on Claim: Worker claims row only if attempt matches and video is eligible
      const [fencedClaim] = await this.db
        .update(schema.videos)
        .set({
          status: 'processing',
          enqueue_state: 'processing',
          active_job_id: lockToken,
          expected_generation_id: null,
          legacy_callback_attempt: null,
          heartbeat_lease: leaseExpiry(videoId),
          last_error: null,
          updated_at: sql`clock_timestamp()`,
        })
        .where(claimGuard(videoId, targetAttempt))
        .returning({
          id: schema.videos.id,
          storageKey: schema.videos.storage_key,
          resolutions: schema.videos.resolutions,
          duration: schema.videos.duration,
        });

      if (!fencedClaim) {
        this.logger.warn(
          `Worker fenced out on claim for video ${videoId} attempt ${targetAttempt}. Skipping redundant execution.`,
        );
        return;
      }

      // Redis identifies a delivery. Read media inputs from the claim itself,
      // even when a stale payload carries the correct dispatch identity.
      const { storageKey, resolutions, duration } = fencedClaim;

      // The database lease still needs a heartbeat if Redis was unavailable.
      renewalTimer = setInterval(async () => {
        try {
          const renewed =
            !acquired ||
            (await this.redisService.renewLock(lockKey, lockToken, 600));
          if (!renewed) {
            isLockValid = false;
            this.logger.error(
              `Distributed lock renewal returned false for video ${videoId}. Aborting execution.`,
            );
            await this.ffmpegService.terminateActiveProcess(videoId, 5000);
            return;
          }
          const [fencedLease] = await this.db
            .update(schema.videos)
            .set({
              heartbeat_lease: leaseExpiry(videoId),
            })
            .where(workerGuard(videoId, targetAttempt, lockToken))
            .returning({ id: schema.videos.id });

          if (!fencedLease) {
            isLockValid = false;
            this.logger.error(
              `Database heartbeat lease renewal fenced out for video ${videoId} (attempt ${targetAttempt}): lease ownership superseded. Aborting execution.`,
            );
            await this.ffmpegService.terminateActiveProcess(videoId, 5000);
            return;
          }
        } catch (err: unknown) {
          isLockValid = false;
          this.logger.error(
            `Heartbeat renewal failed for video ${videoId}. Aborting.`,
          );
          await this.ffmpegService.terminateActiveProcess(videoId, 5000);
        }
      }, 30_000);
      if (typeof renewalTimer.unref === 'function') {
        renewalTimer.unref();
      }

      // 2. Check if video is already ready (Idempotency)
      const [existing] = await this.db
        .select({
          status: schema.videos.status,
          masterKey: schema.videos.master_m3u8_key,
        })
        .from(schema.videos)
        .where(eq(schema.videos.id, videoId))
        .limit(1);

      if (existing?.status === 'ready' && existing.masterKey) {
        this.logger.log(
          `Video ${videoId} is already ready. Skipping redundant job.`,
        );
        return;
      }

      this.logger.log(
        `Transcoding video ${videoId} started (attempt ${targetAttempt}).`,
      );

      executing = true;
      if (!this.ffmpegService) {
        throw new TranscodeFailure(
          'configuration',
          'FfmpegService is not available for video transcoding',
        );
      }

      if (!storageKey) {
        throw new TranscodeFailure(
          'source_missing',
          `Cannot transcode video ${videoId}: storageKey is missing`,
        );
      }

      fs.mkdirSync(jobDir, { recursive: true });
      cleanupNeeded = true;
      const inputPath = path.join(jobDir, 'source.mp4');

      // Retrieve source video through storage abstraction
      const hasInput = await this.storageService.downloadObjectToFile(
        storageKey,
        inputPath,
        true,
      );

      if (
        !hasInput ||
        !fs.existsSync(inputPath) ||
        fs.statSync(inputPath).size === 0
      ) {
        throw new TranscodeFailure('source_missing');
      }

      if (!isLockValid) {
        throw new TranscodeFailure(
          'ownership_lost',
          `Lock lost prior to FFmpeg transcoding for video ${videoId}`,
        );
      }

      // Probe source video metadata
      const probe = await this.ffmpegService.probeMedia(inputPath);
      const targetRenditions = this.ffmpegService.selectRenditions(
        probe,
        resolutions,
      );

      // Transcode renditions to genuine HLS output
      const outputDir = path.join(jobDir, 'hls');
      const transcodeResult = await this.ffmpegService.transcodeToHls({
        inputPath,
        outputDir,
        videoId,
        probe,
        renditions: targetRenditions,
      });

      if (!isLockValid) {
        throw new TranscodeFailure(
          'ownership_lost',
          `Lock lost during FFmpeg execution for video ${videoId}. Aborting storage uploads.`,
        );
      }

      // Explicit verification of distributed lock ownership before R2 uploads (P1.2)
      let preUploadLockOwner: string | null = null;
      try {
        preUploadLockOwner = await this.redisService.get(lockKey);
      } catch {
        preUploadLockOwner = null;
      }
      if (preUploadLockOwner !== lockToken) {
        throw new TranscodeFailure(
          'ownership_lost',
          `Distributed lock lost for video ${videoId} prior to R2 storage upload.`,
        );
      }

      if (!transcodeResult.masterPlaylistContent) {
        throw new Error('Master playlist content missing after FFmpeg execution');
      }
      const names = targetRenditions.map((r) => r.name);
      const assets = await buildInventory(
        transcodeResult.generatedFiles,
        names,
      );
      const origin = this.storageService.artifactOrigin();
      const receipt = await this.db.transaction((tx) =>
        stagePublication(
          tx,
          { video_id: videoId, attempt: targetAttempt, ...origin },
          assets,
          {
            totalDuration: transcodeResult.probedDuration || duration || 0,
            renditions: names,
          },
          lockToken,
        ),
      );
      const assertOwner = async () => {
        const current = await this.redisService.get(lockKey).catch(() => null);
        if (!isLockValid || current !== lockToken)
          throw new TranscodeFailure(
            'ownership_lost',
            'Distributed lock lost during storage upload for video ' + videoId,
          );
      };
      // Every file is validated against its staged hash and durably read
      // back by putArtifact before the next dependency level is visible.
      const files = transcodeResult.generatedFiles.map((file, i) => ({
        file,
        asset: assets[i],
      }));
      files.sort(
        (a, b) =>
          dependencyOrder(a.file.relativePath) -
          dependencyOrder(b.file.relativePath),
      );
      for (const { file, asset } of files) {
        await assertOwner();
        const bytes = await fs.promises.readFile(file.absolutePath);
        verifyAsset(asset, bytes);
        const key =
          'videos/' +
          videoId +
          '/' +
          receipt.generationId +
          '/' +
          asset.relative_path;
        await this.storageService.putArtifact(origin, key, bytes);
      }

      await assertOwner();
      // Failure to acknowledge a commit is not a failed media execution.
      // Recovery checks the durable winner before retiring the delivery.
      committingReady = true;
      const promoted = await this.db.transaction((tx) =>
        publishGeneration(tx, receipt, origin, lockToken),
      );
      if (!promoted)
        throw new TranscodeFailure(
          'ownership_lost',
          'Database fencing prevented commit for video ' + videoId,
        );

      onTerminal?.();
      this.logger.log(
        `FFmpeg transcoding completed successfully for video ${videoId}. Status: ready.`,
      );
      return;
    } catch (err: unknown) {
      // A failed claim or readiness read grants no authority to write failure.
      if (
        !executing ||
        committingReady ||
        !isLockValid ||
        (err instanceof TranscodeFailure && err.reason === 'ownership_lost')
      )
        throw err;
      const sanitized = failureSummary(err);
      if (this.isShuttingDown) {
        this.logger.warn(
          `Transcoding job for video ${videoId} aborted due to graceful worker shutdown. Preserving state for recovery.`,
        );
        try {
          const stableJobId = dispatchId(videoId, targetAttempt);
          const [released] = await this.db
            .update(schema.videos)
            .set({
              status: 'uploaded',
              enqueue_state: 'enqueued',
              active_job_id: stableJobId,
              heartbeat_lease: null,
              enqueued_at: sql`clock_timestamp()`,
              updated_at: sql`clock_timestamp()`,
            })
            .where(workerGuard(videoId, targetAttempt, lockToken))
            .returning({ id: schema.videos.id });
          if (released) onReleased?.();
          else
            this.logger.warn(
              `Shutdown release fenced out for video ${videoId}.`,
            );
        } catch (dbErr: unknown) {
          this.logger.warn(
            `Failed to reset enqueue_state on shutdown for video ${videoId}`,
          );
        }
      } else {
        this.logger.error(
          `Transcoding job error for video ${videoId}: ${sanitized}`,
        );
        let currentLock: string | null = null;
        try {
          currentLock = await this.redisService.get(lockKey);
        } catch {
          currentLock = null;
        }

        if (currentLock !== lockToken) {
          this.logger.warn(
            `Worker lost Redis lock ownership for video ${videoId}. Fenced out from failure transition.`,
          );
        } else {
          const marked = await this.markWorkerJobFailed(
            videoId,
            err,
            targetAttempt,
            lockToken,
          );
          if (marked) onTerminal?.();
          else {
            this.logger.warn(
              `Fenced out from marking video ${videoId} failed for attempt ${targetAttempt}.`,
            );
          }
        }
      }
      throw err;
    } finally {
      if (renewalTimer) {
        clearInterval(renewalTimer);
      }
      try {
        if (executing)
          await this.ffmpegService.terminateActiveProcess(videoId, 5000);
        if (cleanupNeeded && fs.existsSync(jobDir)) {
          try {
            fs.rmSync(jobDir, { recursive: true, force: true });
          } catch (cleanupErr: unknown) {
            this.logger.warn(`Failed to clean up job directory`);
          }
        }
      } finally {
        if (acquired) await this.redisService.releaseLock(lockKey, lockToken);
      }
    }
  }

  /**
   * Generates a valid HLS Master playlist referencing authorized variant streams.
   */
  generateMasterPlaylist(
    videoId: string,
    renditions: string[],
    hasAudio = true,
  ): string {
    const lines = [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '# Generated by Vedora Transcoder Engine',
    ];

    const codecAttr = hasAudio ? 'avc1.4d401f,mp4a.40.2' : 'avc1.4d401f';

    for (const rend of renditions) {
      const config = RENDITION_LADDER[rend];
      if (!config) continue;

      const bandwidth =
        (config.videoBitrateKbps + config.audioBitrateKbps) * 1000;
      lines.push(
        `#EXT-X-STREAM-INF:BANDWIDTH=${bandwidth},RESOLUTION=${config.width}x${config.height},FRAME-RATE=${config.fps},CODECS="${codecAttr}"`,
      );
      lines.push(`${rend}/index.m3u8`);
    }

    return lines.join('\n') + '\n';
  }

  /**
   * Generates a valid HLS Variant playlist for a specific rendition.
   */
  generateVariantPlaylist(rendition: string, durationSec: number): string {
    const config = RENDITION_LADDER[rendition];
    const segmentDuration = config ? config.segmentDurationSec : 4;
    const numSegments = Math.max(1, Math.ceil(durationSec / segmentDuration));

    const lines = [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      `#EXT-X-TARGETDURATION:${segmentDuration}`,
      '#EXT-X-MEDIA-SEQUENCE:0',
    ];

    for (let i = 0; i < numSegments; i++) {
      const isLast = i === numSegments - 1;
      const segTime = isLast
        ? (durationSec % segmentDuration || segmentDuration).toFixed(6)
        : segmentDuration.toFixed(6);
      lines.push(`#EXTINF:${segTime},`);
      lines.push(`segment_${String(i).padStart(3, '0')}.ts`);
    }

    lines.push('#EXT-X-ENDLIST');
    return lines.join('\n') + '\n';
  }

  /**
   * Process incoming cloud transcoder webhook.
   */
  async handleWebhook(
    signature: string | undefined,
    rawPayload: Buffer | string | undefined,
    dto: TranscoderWebhookDto,
  ): Promise<{ success: boolean; message: string }> {
    if (
      !rawPayload ||
      (Buffer.isBuffer(rawPayload) && rawPayload.length === 0) ||
      (typeof rawPayload === 'string' && rawPayload.trim().length === 0)
    ) {
      throw new BadRequestException(
        'Missing raw request body for webhook signature verification',
      );
    }

    // Verify signature
    this.verifyWebhookSignature(signature, rawPayload);

    const loadVideo = () =>
      this.db
        .select()
        .from(schema.videos)
        .where(eq(schema.videos.id, dto.videoId))
        .limit(1);
    const [video] = await loadVideo();

    if (!video) {
      throw new NotFoundException(`Video with ID ${dto.videoId} not found`);
    }

    if (
      dto.attempt === undefined ||
      dto.attempt === null ||
      typeof dto.attempt !== 'number' ||
      dto.attempt < 1 ||
      dto.attempt > MAX_ATTEMPT ||
      !Number.isInteger(dto.attempt)
    ) {
      throw new BadRequestException(
        'Webhook payload must specify a valid positive integer attempt',
      );
    }

    const { videoId, attempt } = dto;
    const refused = {
      success: false,
      message:
        dto.status === 'failed'
          ? 'Fenced out: failure not registered'
          : 'Fenced out: active worker holds lease, video not in processing state, or callback evidence changed',
    };
    if (video.attempt !== attempt) return refused;
    if (
      video.status === 'processing' &&
      dto.status === 'completed' &&
      !dto.masterKey?.endsWith('.m3u8')
    ) {
      throw new BadRequestException('Invalid master manifest key format');
    }
    const legacy =
      dto.receiptVersion === undefined &&
      dto.generationId === undefined &&
      dto.inventorySha256 === undefined;
    let receipt: Receipt | undefined;
    if (legacy) {
      if (
        video.legacy_callback_attempt !== attempt ||
        video.expected_generation_id ||
        (!legacyFailureWithoutMaster(dto) &&
          dto.masterKey !== 'videos/' + videoId + '/master.m3u8')
      )
        return refused;
    } else {
      if (
        dto.receiptVersion !== 1 ||
        !dto.generationId ||
        !dto.inventorySha256 ||
        dto.generationId !== video.expected_generation_id ||
        dto.masterKey !==
          'videos/' + videoId + '/' + dto.generationId + '/master.m3u8' ||
        (dto.status === 'completed' && dto.errorMessage !== undefined)
      )
        return refused;
      receipt = {
        ...dto,
        masterKey: dto.masterKey,
        receiptVersion: 1,
        generationId: dto.generationId,
        inventorySha256: dto.inventorySha256,
      };
    }

    const replay = async (current: typeof video) => {
      if (
        current?.status !== 'ready' ||
        dto.status !== 'completed' ||
        current.attempt !== attempt ||
        current.master_m3u8_key !== dto.masterKey ||
        current.duration !== dto.totalDuration ||
        current.transcoded_size !== BigInt(dto.transcodedSize) ||
        JSON.stringify(current.resolutions) !== JSON.stringify(dto.renditions)
      )
        return refused;
      if (receipt) {
        if (
          current.expected_generation_id !== receipt.generationId ||
          !(await loadPublication(this.db, receipt, 'published'))
        )
          return refused;
      } else if (
        current.legacy_callback_attempt !== attempt ||
        current.expected_generation_id
      )
        return refused;
      return { success: true, message: 'Video already ready (idempotent)' };
    };
    if (video.status === 'ready') return replay(video);
    if (video.status !== 'processing') return refused;

    if (dto.status === 'failed') {
      const marked = await this.markWebhookJobFailed(
        videoId,
        'external failure',
        attempt,
        receipt,
      );
      if (!marked) return refused;
      return { success: false, message: 'Transcoding failure registered' };
    }
    if (dto.status !== 'completed') return refused;

    let ready: boolean;
    if (receipt) {
      const [eligible] = await this.db
        .select({ id: schema.videos.id })
        .from(schema.videos)
        .where(
          and(
            callbackGuard(videoId, attempt),
            callbackIdentity(videoId, attempt, receipt),
          ),
        )
        .limit(1);
      if (!eligible) return replay((await loadVideo())[0]);
      const staged = await loadPublication(this.db, receipt, 'staged');
      if (!staged) return replay((await loadVideo())[0]);
      // A signed callback is a notification. Verify each object from the
      // origin staged by the dispatcher, outside the promotion transaction.
      const manifests = new Map<string, Buffer>();
      for (const asset of staged.assets) {
        const key =
          'videos/' +
          videoId +
          '/' +
          receipt.generationId +
          '/' +
          asset.relative_path;
        let bytes: Buffer;
        try {
          bytes = await this.storageService.readArtifact(staged.origin, key);
        } catch {
          throw new ServiceUnavailableException(
            'Artifact verification unavailable',
          );
        }
        try {
          verifyAsset(asset, bytes);
        } catch {
          return refused;
        }
        if (asset.relative_path.endsWith('.m3u8'))
          manifests.set(asset.relative_path, bytes);
      }
      try {
        validateGraph(staged.assets, manifests, dto.renditions);
      } catch {
        return refused;
      }
      const expected = receipt;
      ready = await this.db.transaction((tx) =>
        publishGeneration(tx, expected, staged.origin),
      );
    } else {
      ready = await this.commitCallback(
        and(callbackGuard(videoId, attempt), callbackIdentity(videoId, attempt)),
        {
          ...terminalFields('ready'),
          master_m3u8_key: dto.masterKey,
          duration: dto.totalDuration,
          transcoded_size: BigInt(dto.transcodedSize),
          resolutions: dto.renditions,
        },
      );
    }
    if (!ready) return replay((await loadVideo())[0]);
    return { success: true, message: 'Video marked ready' };
  }

  /**
   * Verify HMAC-SHA256 signature for cloud transcoder webhooks against the raw request body.
   */
  verifyWebhookSignature(
    signatureHeader: string | undefined,
    rawPayload: Buffer | string | undefined,
  ): void {
    const webhookSecret = this.configService.get<string>(
      'transcoder.webhookSecret',
    );
    const trimmed = webhookSecret?.trim();

    if (!trimmed || trimmed.length < 32) {
      throw new UnauthorizedException(
        'Transcoder webhook secret is not configured or does not meet minimum length requirement',
      );
    }

    if (!signatureHeader) {
      throw new UnauthorizedException('Missing x-transcoder-signature header');
    }

    if (
      !rawPayload ||
      (Buffer.isBuffer(rawPayload) && rawPayload.length === 0) ||
      (typeof rawPayload === 'string' && rawPayload.trim().length === 0)
    ) {
      throw new BadRequestException(
        'Missing raw request body for webhook signature verification',
      );
    }

    const payloadBuffer = Buffer.isBuffer(rawPayload)
      ? rawPayload
      : Buffer.from(rawPayload, 'utf8');

    const computed = crypto
      .createHmac('sha256', trimmed)
      .update(payloadBuffer)
      .digest('hex');

    const signature = signatureHeader.replace(/^sha256=/, '').trim();

    const bufA = Buffer.from(computed, 'utf8');
    const bufB = Buffer.from(signature, 'utf8');

    if (bufA.length !== bufB.length || !crypto.timingSafeEqual(bufA, bufB)) {
      throw new UnauthorizedException('Invalid transcoder webhook signature');
    }
  }

  // Retain the public helper for callers, but never persist arbitrary text.
  sanitizeErrorMessage(raw: string): string {
    return failureSummary(raw);
  }

  /**
   * True acknowledges a durable replacement or terminal outcome.
   * STRICT FENCING:
   * 1. Requires exact matching video ID.
   * 2. Requires exact matching attempt number.
   * 3. Requires status = 'processing'.
   * 4. MANDATORY ownerToken: Requires active_job_id = ownerToken.
   * 5. Requires heartbeat_lease > NOW(): Worker must hold an active, unexpired lease.
   */
  async markWorkerJobFailed(
    videoId: string,
    reason: unknown,
    attempt: number,
    ownerToken: string,
  ): Promise<boolean> {
    if (
      !ownerToken ||
      typeof ownerToken !== 'string' ||
      ownerToken.trim().length === 0
    ) {
      this.logger.error(
        `Worker failure transition rejected for video ${videoId}: mandatory ownerToken is missing or invalid.`,
      );
      return false;
    }
    const guard = workerGuard(videoId, attempt, ownerToken);
    if (retryEnabled())
      return commitFailure(this.db, guard, 'worker', classifyFailure(reason));
    return this.failJob(guard, failureSummary(reason));
  }

  async markWebhookJobFailed(
    videoId: string,
    reason: string,
    attempt: number,
    receipt?: Receipt,
  ): Promise<boolean> {
    const guard = and(
      callbackGuard(videoId, attempt),
      callbackIdentity(videoId, attempt, receipt),
    );
    if (retryEnabled())
      return commitFailure(this.db, guard, 'callback', 'callback');
    return this.commitCallback(
      guard,
      terminalFields('failed', failureSummary(new TranscodeFailure('callback'))),
    );
  }

  // PostgreSQL can evaluate NOT EXISTS before waiting for a cleanup writer.
  // Recheck the full guard in a fresh statement after acquiring the video lock.
  private async commitCallback(
    guard: SQL | undefined,
    values: PgUpdateSetSource<typeof schema.videos>,
  ): Promise<boolean> {
    if (!guard) return false;
    return this.db.transaction(async (tx) => {
      const [locked] = await tx
        .select({ id: schema.videos.id })
        .from(schema.videos)
        .where(guard)
        .for('update');
      if (!locked) return false;
      const [updated] = await tx
        .update(schema.videos)
        .set(values)
        .where(guard)
        .returning({ id: schema.videos.id });
      return Boolean(updated);
    });
  }

  async markSweeperJobFailed(
    videoId: string,
    reason: string,
    attempt: number,
    observed: RecoverySnapshot,
  ): Promise<boolean> {
    if (recoveryAttempt({ attempt, cycle_attempt: observed.cycle_attempt })) {
      return false;
    }
    const guard = recoveryGuard(videoId, attempt, observed);
    if (retryEnabled())
      return commitFailure(this.db, guard, 'sweeper', 'lease_expired');
    return this.failJob(
      guard,
      attempt === MAX_ATTEMPT
        ? 'Execution identity exhausted'
        : 'Transcoding job exceeded maximum 3 retry attempts',
    );
  }

  private async failJob(
    guard: ReturnType<typeof workerGuard>,
    reason: string,
  ): Promise<boolean> {
    const [failed] = await this.db
      .update(schema.videos)
      .set(terminalFields('failed', reason))
      .where(guard)
      .returning({ id: schema.videos.id });
    return Boolean(failed);
  }

  /**
   * Backward-compatible alias for worker failure transitions. Enforces mandatory ownerToken.
   */
  async markVideoFailed(
    videoId: string,
    reason: string,
    attempt: number,
    ownerToken: string,
  ): Promise<boolean> {
    return this.markWorkerJobFailed(videoId, reason, attempt, ownerToken);
  }

  // Never requeue mutable attributes from an interrupted Redis payload.
  private recoveryJob(row: RecoveryRow, attempt: number): TranscodeJobData {
    if (!row.storage_key) throw new Error('Missing stored source');
    return {
      videoId: row.id,
      userId: row.user_id,
      storageKey: row.storage_key,
      bucketId: row.bucket_id || undefined,
      resolutions: row.resolutions,
      title: row.title,
      slug: row.slug,
      duration: row.duration,
      attempt,
      jobId: dispatchId(row.id, attempt),
    };
  }

  // Process every page, even if the first 50 rows are already queued or
  // blocked. A failed item remains discoverable without starving its peers.
  private async sweepRows(
    predicate: SQL | undefined,
    visit: (row: RecoveryRow) => Promise<boolean>,
    recovered: Set<string>,
  ) {
    let after: string | undefined;
    try {
      for (;;) {
        const page = await this.db
          .select(recoveryColumns)
          .from(schema.videos)
          .where(
            and(predicate, after ? gt(schema.videos.id, after) : undefined),
          )
          .orderBy(schema.videos.id)
          .limit(50);
        for (const row of page) {
          try {
            if (await visit(row)) recovered.add(row.id);
          } catch {
            this.logger.warn(
              `Unconfirmed recovery for video ${row.id}. Retaining durable state.`,
            );
          }
        }
        if (page.length < 50) break;
        after = page[page.length - 1].id;
      }
    } catch {
      this.logger.warn('Recovery scan unavailable. Will retry at next sweep.');
    }
  }

  // Normalize a legacy processing/enqueued row even when its delivery already
  // exists: a worker can only claim uploaded/enqueued. Unknown identities stay
  // untouched for operator review.
  private async replay(row: RecoveryRow, stale?: SQL) {
    const id = dispatchId(row.id, row.attempt);
    if (row.attempt < 1 || row.active_job_id !== id) return false;
    // Processing-list replay already checked the ready list after observing
    // this row version. Only a stale scan has yet to look up the delivery.
    const delivered =
      stale && (await this.hasDispatch(row.id, row.attempt, id));
    if (delivered && row.status === 'uploaded' && !row.heartbeat_lease)
      return false;
    const job = this.recoveryJob(row, row.attempt);
    const [reserved] = await this.db
      .update(schema.videos)
      .set({
        status: 'uploaded',
        heartbeat_lease: null,
        enqueued_at: sql`clock_timestamp()`,
        updated_at: sql`clock_timestamp()`,
      })
      .where(and(replayGuard(row), stale))
      .returning({ id: schema.videos.id });
    if (!reserved) return false;
    if (!delivered) await this.pushJob(JSON.stringify(job));
    return true;
  }

  private async recoverExpired(row: RecoveryRow, legacy = false) {
    if (retryEnabled()) {
      return commitFailure(
        this.db,
        recoveryGuard(row.id, row.attempt, row),
        'sweeper',
        'lease_expired',
      );
    }
    const next = recoveryAttempt(row);
    if (!next) {
      return this.markSweeperJobFailed(
        row.id,
        row.attempt === MAX_ATTEMPT
          ? 'Execution identity exhausted'
          : 'Transcoding job exceeded maximum 3 retry attempts',
        row.attempt,
        row,
      );
    }

    const job = this.recoveryJob(row, next.attempt);
    if (legacy) job.attempts = next.attempt;
    // A crash or Redis zero after this commit leaves a scan-visible reservation.
    const [reserved] = await this.db
      .update(schema.videos)
      .set({
        status: 'uploaded',
        heartbeat_lease: null,
        ...next,
        active_job_id: job.jobId,
        enqueue_state: 'enqueued',
        enqueued_at: sql`clock_timestamp()`,
        updated_at: sql`clock_timestamp()`,
      })
      .where(recoveryGuard(row.id, row.attempt, row))
      .returning({ id: schema.videos.id });
    if (!reserved) return false;
    await this.pushJob(JSON.stringify(job));
    return true;
  }

  private async reconcileProcessing(raw: string, recovered: Set<string>) {
    const job = parseDelivery(raw, true);
    const acknowledge = () =>
      this.redisService.lrem(PROCESSING_QUEUE_KEY, 1, raw);
    if (!job || (retryEnabled() && !videoUuid.test(job.videoId))) {
      await this.retireMalformed(raw);
      return;
    }
    if (await this.redisService.get(CACHE_KEYS.transcodeLock(job.videoId)))
      return;
    const load = async () => {
      const [row] = await this.db
        .select(recoveryColumns)
        .from(schema.videos)
        .where(eq(schema.videos.id, job.videoId))
        .limit(1);
      return row;
    };
    const retired = (row: RecoveryRow | undefined) =>
      !row ||
      row.status === 'ready' ||
      row.status === 'failed' ||
      row.attempt > job.attempt ||
      (row.status === 'uploaded' && row.enqueue_state === 'pending');

    // A syntactically invalid UUID can never address a persisted job.
    // A database timeout or rejected query must keep the entry instead.
    let row: RecoveryRow;
    try {
      row = await load();
    } catch (err: unknown) {
      const failure = err as { code?: string; cause?: { code?: string } };
      if (retryEnabled() || (failure?.cause?.code ?? failure?.code) !== '22P02')
        throw err;
      await acknowledge();
      return;
    }
    if (retired(row)) {
      await acknowledge();
      return;
    }
    if (row.attempt !== job.attempt) return;
    if (
      row.status === 'uploaded' &&
      row.enqueue_state === 'enqueued' &&
      job.jobId &&
      row.active_job_id === job.jobId &&
      !row.heartbeat_lease
    ) {
      if (await this.hasDispatch(row.id, row.attempt, job.jobId)) {
        await acknowledge();
        return;
      }
      if (!(await this.replay(row))) return;
    } else if (
      row.status === 'processing' &&
      row.enqueue_state === 'processing'
    ) {
      if (!(await this.recoverExpired(row, !job.jobId))) {
        if (retired(await load())) await acknowledge();
        return;
      }
    } else return;
    recovered.add(row.id);
    await acknowledge();
  }

  // The due index supports deadline ordering and a stable per-query cutoff.
  // No Redis call holds a database lock. Reservation rechecks eligibility.
  async dispatchDueRetries(): Promise<string[]> {
    if (this.isShuttingDown || !retryEnabled()) return [];
    const v = schema.videos;
    const due = await this.db
      .select(recoveryColumns)
      .from(v)
      .where(
        and(
          eq(v.status, 'uploaded'),
          eq(v.enqueue_state, 'pending'),
          sql`trim(${v.storage_key}) <> ''`,
          deadlineGuard(true),
        ),
      )
      .orderBy(v.retry_at, v.id)
      .limit(50);
    const queued: string[] = [];
    for (const row of due) {
      if (this.isShuttingDown || !retryEnabled()) break;
      try {
        const outcome = await this.dispatch(
          this.recoveryJob(row, row.attempt),
          true,
        );
        if (outcome === 'queued') queued.push(row.id);
      } catch {
        this.logger.warn(`Retry dispatch unconfirmed for video ${row.id}.`);
      }
    }
    return queued;
  }

  async recoverStuckJobs(thresholdMs = 15 * 60 * 1000): Promise<string[]> {
    const recovered = new Set<string>();
    const v = schema.videos;
    const stale = sql`coalesce(${v.enqueued_at}, ${v.updated_at}) < clock_timestamp() - ${thresholdMs} * interval '1 millisecond'`;
    await this.sweepRows(
      and(
        or(eq(v.status, 'uploaded'), eq(v.status, 'processing')),
        eq(v.enqueue_state, 'enqueued'),
        or(
          isNull(v.heartbeat_lease),
          lte(v.heartbeat_lease, sql`clock_timestamp()`),
        ),
        stale,
      ),
      (row) => this.replay(row, stale),
      recovered,
    );

    await this.sweepRows(
      and(
        eq(v.status, 'uploaded'),
        eq(v.enqueue_state, 'pending'),
        isNull(v.retry_at),
        sql`${v.updated_at} < clock_timestamp() - interval '10 seconds'`,
      ),
      (row) =>
        this.enqueueTranscodeJob(this.recoveryJob(row, row.attempt || 1)),
      recovered,
    );

    await this.sweepRows(
      and(
        eq(v.status, 'processing'),
        eq(v.enqueue_state, 'processing'),
        lte(v.heartbeat_lease, sql`clock_timestamp()`),
      ),
      async (row) => {
        if (await this.redisService.get(CACHE_KEYS.transcodeLock(row.id)))
          return false;
        return this.recoverExpired(row);
      },
      recovered,
    );

    try {
      const entries = await this.redisService.lrange(
        PROCESSING_QUEUE_KEY,
        0,
        -1,
      );
      for (const raw of entries) {
        try {
          await this.reconcileProcessing(raw, recovered);
        } catch {
          this.logger.warn(
            'Processing handoff unconfirmed. Retaining entry for reconciliation.',
          );
        }
      }
    } catch {
      this.logger.warn(
        'Processing queue unavailable. Will retry at next sweep.',
      );
    }

    if (recovered.size && process.env.APP_ROLE !== 'api') {
      setImmediate(() => {
        void this.processNextJob();
      });
    }
    return [...recovered];
  }
}
