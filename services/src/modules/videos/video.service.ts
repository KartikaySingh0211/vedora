import {
  Injectable,
  Inject,
  NotFoundException,
  BadRequestException,
  ConflictException,
  HttpException,
  UnauthorizedException,
  ServiceUnavailableException,
  Logger,
  Optional,
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { eq, and, desc, sql, inArray, gt } from 'drizzle-orm';
import { DRIZZLE_DB } from '../../database/database.module';
import type { DrizzleDb } from '../../database/database.module';
import {
  videos,
  playlist,
  playlist_memberships,
  VideoStatus,
} from '../../database/schema';
import type { Video } from '../../database/schema';
import { CreateVideoInitDto } from './dto/create-video-init.dto';
import { CompleteVideoUploadDto } from './dto/complete-video-upload.dto';
import { captureDeletion } from '../transcoder/artifact.store';
import {
  StorageService,
  StorageInitiateResult,
  type UploadTarget,
} from '../../infra/storage/storage.service';
import { partCount } from '../../infra/storage/multipart';
import {
  calculateEstimatedTranscodedSize,
  getUserStorageCapBytes,
  GIB_BYTES,
} from '../../config/plans.config';
import { resolveDeadLetter } from '../transcoder/retry-store';
import { dispatchId, nextAttempt } from '../transcoder/job-lifecycle';
import { TranscoderService } from '../transcoder/transcoder.service';
import {
  bindUpload,
  claimUpload,
  closeUpload,
  findSession,
  lockOwnerQuota,
  recordMembership,
  releaseCompletion,
  renewCompletion,
  reserveUpload,
  type UploadSession,
} from './upload-session.store';

type Completion =
  | { kind: 'done'; video: Video }
  | { kind: 'verify'; target: UploadTarget; legacy: boolean }
  | { kind: 'claimed'; target: UploadTarget; legacy: boolean; version: number };

type Tx = Parameters<Parameters<DrizzleDb['transaction']>[0]>[0];

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function targetOf(session: UploadSession): UploadTarget {
  return {
    backend: session.backend,
    bucket: session.bucket,
    key: session.object_key,
    size: Number(session.expected_size),
  };
}

function assertMapping(video: Video, session: UploadSession): void {
  if (
    video.user_id !== session.user_id ||
    video.id !== session.video_id ||
    video.storage_key !== session.object_key ||
    video.bucket_id !== session.bucket ||
    video.size !== session.expected_size
  ) {
    throw new ConflictException('Video does not match its upload session');
  }
}

export interface VideoResponse {
  id: string;
  userId: string;
  playlistId: string | null;
  title: string;
  slug: string;
  description: string | null;
  tags: string[];
  storageKey: string | null;
  bucketId: string | null;
  size: number;
  estimatedTranscodedSize: number;
  transcodedSize: number | null;
  duration: number;
  status: VideoStatus;
  resolutions: string[];
  thumbnailUrl: string | null;
  generateSubtitles: boolean;
  includeWatermark: boolean;
  masterM3u8Key: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface VideoInitResponse {
  video: VideoResponse;
  uploadData: StorageInitiateResult;
  bucketId: string;
}

@Injectable()
export class VideoService {
  private readonly logger = new Logger(VideoService.name);

  constructor(
    @Inject(DRIZZLE_DB) private readonly db: DrizzleDb,
    private readonly storageService: StorageService,
    @Optional() private readonly transcoderService?: TranscoderService,
  ) {}

  /**
   * Safely serialize database video entity to API JSON response
   * Converts BigInt sizes to safe JavaScript numbers
   */
  private serializeVideo(row: Video): VideoResponse {
    return {
      id: row.id,
      userId: row.user_id,
      playlistId: row.playlist_id,
      title: row.title,
      slug: row.slug,
      description: row.description,
      tags: row.tags || [],
      storageKey: row.storage_key,
      bucketId: row.bucket_id,
      size: Number(row.size),
      estimatedTranscodedSize: Number(row.estimated_transcoded_size),
      transcodedSize: row.transcoded_size ? Number(row.transcoded_size) : null,
      duration: row.duration,
      status: row.status,
      resolutions: row.resolutions || ['720p'],
      thumbnailUrl: row.thumbnail_url,
      generateSubtitles: row.generate_subtitles,
      includeWatermark: row.include_watermark,
      masterM3u8Key: row.master_m3u8_key,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  /**
   * Compute total active storage reserved/utilized by a user in bytes.
   * Scoped to non-failed, non-deleted lifecycle states.
   */
  private async calculateUserActiveStorageUsage(
    tx: Parameters<Parameters<DrizzleDb['transaction']>[0]>[0],
    userId: string,
  ): Promise<bigint> {
    const activeVideos = await tx
      .select({
        size: videos.size,
        estimatedTranscodedSize: videos.estimated_transcoded_size,
      })
      .from(videos)
      .where(
        and(
          eq(videos.user_id, userId),
          inArray(videos.status, [
            'uploading',
            'uploaded',
            'processing',
            'ready',
          ]),
        ),
      );

    let currentUsage = 0n;
    for (const v of activeVideos) {
      currentUsage += BigInt(v.size) + BigInt(v.estimatedTranscodedSize);
    }
    return currentUsage;
  }

  private async assertCapacity(
    tx: Tx,
    userId: string,
    incomingReservation: bigint,
    retry: boolean,
  ): Promise<void> {
    const userStorageCapBytes = getUserStorageCapBytes();
    // Check active storage under the existing per-owner quota lock.
    const currentUsage = await this.calculateUserActiveStorageUsage(tx, userId);

    if (currentUsage + incomingReservation > userStorageCapBytes) {
      if (retry)
        throw new BadRequestException('Storage quota exceeded for retry');
      const currentGb = (Number(currentUsage) / Number(GIB_BYTES)).toFixed(2);
      const incomingGb = (
        Number(incomingReservation) / Number(GIB_BYTES)
      ).toFixed(2);
      const capGb = (Number(userStorageCapBytes) / Number(GIB_BYTES)).toFixed(
        0,
      );

      throw new BadRequestException(
        `Storage quota exceeded. Current active storage (${currentGb} GiB) plus incoming reservation (${incomingGb} GiB) exceeds storage capacity limit of ${capGb} GiB.`,
      );
    }
  }

  // Drizzle errors can contain bound parameters including provider IDs.
  // Never let a raw query error reach the HTTP exception logger.
  private async uploadTransaction<T>(run: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await this.db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL lock_timeout = '5s'`);
        return run(tx);
      });
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw new ServiceUnavailableException(
        'Upload transaction unavailable. Retry later.',
      );
    }
  }

  private async lockVideo(
    tx: Tx,
    userId: string,
    videoId: string,
  ): Promise<Video> {
    await lockOwnerQuota(tx, userId);
    const [video] = await tx
      .select()
      .from(videos)
      .where(and(eq(videos.id, videoId), eq(videos.user_id, userId)))
      .for('update');
    if (!video) throw new NotFoundException('Video not found or access denied');
    return video;
  }

  async initVideo(
    userId: string,
    dto: CreateVideoInitDto,
    idempotencyKey?: string,
  ): Promise<VideoInitResponse> {
    if (!userId) throw new UnauthorizedException('Authentication required');
    if (
      idempotencyKey !== undefined &&
      (typeof idempotencyKey !== 'string' ||
        !/^[\x21-\x2b\x2d-\x7e]{1,255}$/.test(idempotencyKey))
    ) {
      throw new BadRequestException('Invalid Idempotency-Key');
    }
    const keyDigest = idempotencyKey ? digest(idempotencyKey) : null;
    // Reject unrepresentable inventories before committing a reservation.
    partCount(dto.size);
    const rawSizeBytes = BigInt(dto.size);
    const resolutions = dto.resolutions?.length ? dto.resolutions : ['720p'];
    const estimatedTranscodedSize = calculateEstimatedTranscodedSize(
      rawSizeBytes,
      resolutions,
    );
    const incomingReservation = rawSizeBytes + estimatedTranscodedSize;
    // Explicit field order and defaults make the fingerprint independent of
    // JSON object order and distinguish inputs that affect stored metadata.
    const metadata = {
      playlist_id: dto.playlistId?.toLowerCase() || null,
      title: dto.title,
      slug: dto.slug,
      description: dto.description || null,
      tags: dto.tags || [],
      duration: dto.duration || 0,
      resolutions,
      generate_subtitles: dto.generateSubtitles ?? false,
      include_watermark: dto.includeWatermark ?? false,
    };
    const fingerprint = digest(JSON.stringify({ ...metadata, size: dto.size }));
    const intent = await this.uploadTransaction(async (tx) => {
      await lockOwnerQuota(tx, userId);
      // Look up before charging quota. Closed and deleted sessions retain the
      // key and cannot silently create a new reservation.
      if (keyDigest) {
        const session = await findSession(tx, userId, { keyDigest });
        if (session) {
          if (
            session.fingerprint !== fingerprint ||
            session.expected_size !== rawSizeBytes
          ) {
            throw new ConflictException(
              'Idempotency-Key identifies a different upload',
            );
          }
          if (session.closed_at || session.completion_digest) {
            throw new ConflictException('Upload no longer accepts parts');
          }
          const [existing] = await tx
            .select()
            .from(videos)
            .where(
              and(
                eq(videos.id, session.video_id),
                eq(videos.user_id, userId),
                eq(videos.status, 'uploading'),
              ),
            );
          if (!existing)
            throw new ConflictException('Upload no longer available');
          assertMapping(existing, session);
          if (!session.provider_upload_id) {
            // Even after lease expiry an unrecorded create may have succeeded.
            // Only operator reconciliation can safely recover that identity.
            throw new ServiceUnavailableException(
              'Upload initialization pending reconciliation',
            );
          }
          return {
            video: existing,
            target: targetOf(session),
            uploadId: session.provider_upload_id,
          };
        }
      }

      await this.assertCapacity(tx, userId, incomingReservation, false);

      // Verify playlist ownership before reserving storage.
      if (dto.playlistId) {
        const [playlistRecord] = await tx
          .select()
          .from(playlist)
          .where(
            and(eq(playlist.id, dto.playlistId), eq(playlist.user_id, userId)),
          );

        if (!playlistRecord) {
          throw new BadRequestException(
            'Specified playlist not found or not owned by authenticated user',
          );
        }
      }

      const backend = this.storageService.isR2Enabled() ? 'r2' : 'local';
      const target: UploadTarget = {
        backend,
        bucket: this.storageService.getDefaultBucketId(),
        key: `raw/${backend}/${randomUUID()}.mp4`,
        size: dto.size,
      };
      const [video] = await tx
        .insert(videos)
        .values({
          ...metadata,
          user_id: userId,
          storage_key: target.key,
          bucket_id: target.bucket,
          size: rawSizeBytes,
          estimated_transcoded_size: estimatedTranscodedSize,
          status: 'uploading',
        })
        .returning();

      const reservation = await reserveUpload(tx, {
        video_id: video.id,
        user_id: userId,
        key_digest: keyDigest,
        fingerprint,
        backend,
        bucket: target.bucket,
        object_key: target.key,
        expected_size: rawSizeBytes,
      });
      if (reservation !== 'created')
        throw new ConflictException('Upload reservation conflict');
      const version = await claimUpload(tx, video.id, 0);
      if (!version)
        throw new ServiceUnavailableException('Upload reservation unavailable');
      return { video, target, version };
    });

    const { video, target } = intent;
    let uploadId = intent.uploadId;
    if (intent.version !== undefined) {
      const version = intent.version;
      const created = await this.storageService.createUpload(target);
      if (!created?.trim())
        throw new ServiceUnavailableException('Upload identity unavailable');
      await this.uploadTransaction(async (tx) => {
        const current = await this.lockVideo(tx, userId, video.id);
        if (
          current.status !== 'uploading' ||
          current.storage_key !== target.key ||
          current.bucket_id !== target.bucket ||
          current.size !== rawSizeBytes ||
          !(await bindUpload(tx, video.id, version, created))
        ) {
          throw new ServiceUnavailableException(
            'Upload initialization requires reconciliation',
          );
        }
      });
      uploadId = created;
    }
    if (!uploadId)
      throw new ServiceUnavailableException('Upload identity unavailable');
    const uploadData = await this.storageService.refreshUpload(
      target,
      uploadId,
    );
    // Signing may overlap with completion or deletion. Refuse to hand out
    // credentials if the session was frozen in the meantime.
    const active = await this.uploadTransaction(async (tx) => {
      const current = await this.lockVideo(tx, userId, video.id);
      const session = await findSession(tx, userId, { videoId: video.id });
      if (
        !session ||
        session.closed_at ||
        session.completion_digest ||
        session.provider_upload_id !== uploadId ||
        current.status !== 'uploading' ||
        uploadData.uploadId !== uploadId ||
        uploadData.key !== session.object_key
      ) {
        throw new ConflictException('Upload no longer accepts parts');
      }
      assertMapping(current, session);
      return current;
    });
    return {
      video: this.serializeVideo(active),
      uploadData,
      bucketId: target.bucket,
    };
  }

  private async legacyTarget(
    tx: Tx,
    video: Video,
    uploadId: string,
  ): Promise<UploadTarget> {
    const { bucket_id: bucket, storage_key: key } = video;
    const local = uploadId.startsWith('vdr_upl_');
    if (
      !bucket ||
      !key ||
      !key.startsWith(`raw/${bucket}/`) ||
      !/^\d+-[a-z0-9-]+\.mp4$/.test(key.slice(`raw/${bucket}/`.length)) ||
      (local ? bucket !== 'vedora-local' : bucket === 'vedora-local')
    ) {
      throw new ConflictException(
        'Legacy upload identity cannot be established',
      );
    }
    // Old keys were timestamp-based. A provider receipt cannot disambiguate
    // two different video rows pointing at the same object.
    const owners = await tx
      .select({ id: videos.id })
      .from(videos)
      .where(and(eq(videos.bucket_id, bucket), eq(videos.storage_key, key)))
      .limit(2);
    if (owners.length !== 1 || owners[0].id !== video.id) {
      throw new ConflictException('Ambiguous legacy upload identity');
    }
    return {
      backend: local ? 'local' : 'r2',
      bucket,
      key,
      size: Number(video.size),
    };
  }

  private async prepareCompletion(
    userId: string,
    dto: CompleteVideoUploadDto,
    receipt: string,
    verified?: UploadTarget,
  ): Promise<Completion> {
    return this.uploadTransaction<Completion>(async (tx) => {
      const video = await this.lockVideo(tx, userId, dto.videoId);
      if (
        !video.bucket_id ||
        !video.storage_key ||
        video.storage_key !== dto.storageKey
      ) {
        throw new BadRequestException(
          'Storage key does not match initialized upload',
        );
      }
      if (dto.parts.length !== partCount(Number(video.size))) {
        throw new BadRequestException('Expected every upload part');
      }

      const session = await findSession(tx, userId, { videoId: video.id });
      if (session) {
        assertMapping(video, session);
        if (!session.provider_upload_id) {
          throw new ServiceUnavailableException(
            'Upload initialization pending reconciliation',
          );
        }
        if (
          session.provider_upload_id !== dto.uploadId ||
          (session.completion_digest && session.completion_digest !== receipt)
        ) {
          throw new ConflictException(
            'Completion conflicts with the bound upload',
          );
        }
        if (
          session.closed_at &&
          session.completion_digest === receipt &&
          video.status !== 'uploading'
        ) {
          return { kind: 'done', video };
        }
      }
      if (
        video.status !== 'uploading' ||
        video.attempt !== 0 ||
        session?.closed_at
      ) {
        throw new ConflictException(
          'No matching completion receipt for this video',
        );
      }

      const target = session
        ? targetOf(session)
        : await this.legacyTarget(tx, video, dto.uploadId);
      const legacy = session?.legacy ?? true;
      // Reject bad IDs, missing chunks and invalid ETags before freezing a
      // receipt. Retries go straight to reconciliation because the provider
      // may already have consumed the parts on a previous successful call.
      if (!session?.completion_digest && !verified)
        return { kind: 'verify', target, legacy };
      if (
        verified &&
        (verified.key !== target.key ||
          verified.backend !== target.backend ||
          verified.size !== target.size ||
          verified.bucket !== target.bucket)
      ) {
        throw new ConflictException(
          'Upload target changed during verification',
        );
      }
      if (!session) {
        const result = await reserveUpload(tx, {
          video_id: video.id,
          user_id: userId,
          key_digest: null,
          fingerprint: digest(JSON.stringify(['legacy', video.id, target])),
          backend: target.backend,
          bucket: target.bucket,
          object_key: target.key,
          expected_size: video.size,
          legacy: true,
        });
        if (result !== 'created')
          throw new ConflictException('Legacy upload cannot be bound');
      }
      const version = await claimUpload(tx, video.id, session?.version ?? 0, {
        uploadId: dto.uploadId,
        digest: receipt,
      });
      if (!version)
        throw new ServiceUnavailableException(
          'Upload completion busy. Retry later.',
        );
      return { kind: 'claimed', target, legacy, version };
    });
  }

  private async finalizeClaim(
    claim: Extract<Completion, { kind: 'claimed' }>,
    dto: CompleteVideoUploadDto,
  ): Promise<void> {
    // A multi-GiB assembly can outlast one lease. Renew only while still
    // live, and always require the database fence again at publication.
    let renewal: Promise<void> | undefined;
    const timer = setInterval(() => {
      if (renewal) return;
      renewal = this.uploadTransaction((tx) =>
        renewCompletion(tx, dto.videoId, claim.version),
      )
        .then((live) => {
          if (!live) clearInterval(timer);
        })
        .catch(() => clearInterval(timer))
        .finally(() => {
          renewal = undefined;
        });
    }, 20000);
    try {
      await this.storageService.finalizeUpload(
        claim.target,
        dto.uploadId,
        dto.parts,
        claim.legacy,
      );
    } finally {
      clearInterval(timer);
      await renewal;
    }
  }

  async completeVideo(
    userId: string,
    dto: CompleteVideoUploadDto,
  ): Promise<VideoResponse> {
    if (!userId) throw new UnauthorizedException('Authentication required');
    if (
      typeof dto.uploadId !== 'string' ||
      !dto.uploadId.trim() ||
      !Array.isArray(dto.parts) ||
      !dto.parts.length ||
      dto.parts.some(
        (part, index) =>
          part?.PartNumber !== index + 1 ||
          typeof part.ETag !== 'string' ||
          !part.ETag.trim(),
      )
    ) {
      throw new BadRequestException(
        'Upload ID and ordered parts with nonempty ETags are required',
      );
    }
    const receipt = digest(
      JSON.stringify([
        dto.duration,
        dto.parts.map((part) => [part.PartNumber, part.ETag]),
      ]),
    );
    let prepared = await this.prepareCompletion(userId, dto, receipt);
    if (prepared.kind === 'verify') {
      const { target, legacy } = prepared;
      try {
        await this.storageService.verifyUploadParts(
          target,
          dto.uploadId,
          dto.parts,
          legacy,
        );
      } catch (error) {
        // A concurrent winner may have consumed the provider inventory
        // during preflight. Only a previously frozen receipt can supersede
        // this error. Never bind evidence that just failed verification.
        prepared = await this.prepareCompletion(userId, dto, receipt);
        if (prepared.kind === 'verify') {
          if (error instanceof HttpException) throw error;
          throw new ServiceUnavailableException(
            'Storage verification unavailable',
          );
        }
      }
      if (prepared.kind === 'verify') {
        prepared = await this.prepareCompletion(userId, dto, receipt, target);
      }
    }
    if (prepared.kind === 'done') return this.serializeVideo(prepared.video);
    if (prepared.kind !== 'claimed')
      throw new ServiceUnavailableException('Upload claim unavailable');
    const { version } = prepared;
    let updatedVideo: Video;
    try {
      await this.finalizeClaim(prepared, dto);
      updatedVideo = await this.uploadTransaction(async (tx) => {
        const current = await this.lockVideo(tx, userId, dto.videoId);
        const session = await findSession(tx, userId, { videoId: dto.videoId });
        if (
          !session ||
          session.completion_digest !== receipt ||
          session.provider_upload_id !== dto.uploadId ||
          session.object_key !== dto.storageKey
        ) {
          throw new ConflictException(
            'Upload identity changed during completion',
          );
        }
        assertMapping(current, session);
        const [updated] = await tx
          .update(videos)
          .set({
            status: 'uploaded',
            enqueue_state: 'pending',
            attempt: 1,
            cycle_attempt: 1,
            duration: dto.duration || current.duration,
            updated_at: sql`clock_timestamp()`,
          })
          .where(
            and(
              eq(videos.id, dto.videoId),
              eq(videos.user_id, userId),
              eq(videos.status, 'uploading'),
              eq(videos.attempt, 0),
            ),
          )
          .returning();
        if (!updated)
          throw new ConflictException('Upload is no longer pending');
        if (
          updated.playlist_id &&
          (await recordMembership(tx, updated.id, updated.playlist_id))
        ) {
          const [incremented] = await tx
            .update(playlist)
            .set({
              total_videos: sql`${playlist.total_videos} + 1`,
            })
            .where(
              and(
                eq(playlist.id, updated.playlist_id),
                eq(playlist.user_id, userId),
              ),
            )
            .returning({ id: playlist.id });
          if (!incremented)
            throw new ConflictException('Playlist ownership changed');
        }
        // Last mutation: waiting for playlist or session locks can consume a lease.
        if (!(await closeUpload(tx, updated.id, version))) {
          throw new ServiceUnavailableException(
            'Upload claim expired. Retry completion.',
          );
        }
        return updated;
      });
    } catch (error) {
      // A new claim can reconcile immediately. If release itself fails, the
      // database lease expires without ever forgetting the frozen receipt.
      await this.uploadTransaction((tx) =>
        releaseCompletion(tx, dto.videoId, version),
      ).catch(() =>
        this.logger.warn('Upload lease release deferred to expiry'),
      );
      if (error instanceof HttpException) throw error;
      throw new ServiceUnavailableException(
        'Storage verification unavailable. Retry completion.',
      );
    }

    // Only the committed winner publishes. The sweeper owns lost delivery.
    if (this.transcoderService) {
      this.transcoderService
        .enqueueTranscodeJob({
          jobId: dispatchId(updatedVideo.id, updatedVideo.attempt),
          videoId: updatedVideo.id,
          userId: updatedVideo.user_id,
          storageKey: updatedVideo.storage_key || dto.storageKey,
          bucketId: updatedVideo.bucket_id || undefined,
          resolutions: updatedVideo.resolutions || ['720p'],
          title: updatedVideo.title,
          slug: updatedVideo.slug,
          duration: updatedVideo.duration,
          attempt: updatedVideo.attempt,
        })
        .catch(() =>
          this.logger.warn(
            `Dispatch pending for video ${updatedVideo.id}. Sweeper will reconcile.`,
          ),
        );
    }
    return this.serializeVideo(updatedVideo);
  }

  /**
   * Safely retries a failed video transcode job.
   */
  async retryTranscode(
    videoId: string,
    userId: string,
  ): Promise<VideoResponse> {
    if (!userId) throw new UnauthorizedException('Authentication required');
    const resetVideo = await this.db.transaction(async (tx) => {
      const videoRecord = await this.lockVideo(tx, userId, videoId);
      if (videoRecord.status !== 'failed') {
        throw new BadRequestException(
          `Only failed videos can be retried. Current status is '${videoRecord.status}'.`,
        );
      }

      const attempt = nextAttempt(videoRecord.attempt);
      if (attempt === null) {
        throw new BadRequestException(
          'No further execution identity available',
        );
      }

      if (!videoRecord.storage_key?.trim()) {
        throw new BadRequestException('Video source is unavailable for retry');
      }
      await this.assertCapacity(
        tx,
        userId,
        videoRecord.size + videoRecord.estimated_transcoded_size,
        true,
      );
      const [reserved] = await tx
        .update(videos)
        .set({
          status: 'uploaded',
          enqueue_state: 'pending',
          attempt,
          cycle_attempt: 1,
          heartbeat_lease: null,
          enqueued_at: null,
          active_job_id: null,
          last_error: null,
          updated_at: sql`clock_timestamp()`,
        })
        .where(
          and(
            eq(videos.id, videoId),
            eq(videos.user_id, userId),
            eq(videos.status, 'failed'),
            eq(videos.attempt, videoRecord.attempt),
          ),
        )
        .returning();

      if (!reserved) {
        throw new BadRequestException(
          'Failed attempt already retried or changed',
        );
      }
      // Resolve any existing evidence even while new scheduling is paused.
      await resolveDeadLetter(tx, videoId, videoRecord.attempt);
      return reserved;
    });

    if (this.transcoderService) {
      await this.transcoderService.enqueueTranscodeJob({
        jobId: dispatchId(resetVideo.id, resetVideo.attempt),
        videoId: resetVideo.id,
        userId: resetVideo.user_id,
        storageKey: resetVideo.storage_key || '',
        bucketId: resetVideo.bucket_id || undefined,
        resolutions: resetVideo.resolutions || ['720p'],
        title: resetVideo.title,
        slug: resetVideo.slug,
        duration: resetVideo.duration,
        attempt: resetVideo.attempt,
      });
    }

    return this.serializeVideo(resetVideo);
  }

  /**
   * List videos for authenticated user with optional playlist filtering
   */
  async listVideos(
    userId: string,
    playlistId?: string,
  ): Promise<VideoResponse[]> {
    if (!userId) {
      throw new UnauthorizedException('Authentication required');
    }

    const conditions = [eq(videos.user_id, userId)];
    if (playlistId) {
      conditions.push(eq(videos.playlist_id, playlistId));
    }

    const records = await this.db
      .select()
      .from(videos)
      .where(and(...conditions))
      .orderBy(desc(videos.created_at));

    return records.map((r) => this.serializeVideo(r));
  }

  /**
   * Fetch single video detail for authenticated owner
   */
  async getVideo(userId: string, videoId: string): Promise<VideoResponse> {
    if (!userId) {
      throw new UnauthorizedException('Authentication required');
    }

    const [record] = await this.db
      .select()
      .from(videos)
      .where(and(eq(videos.id, videoId), eq(videos.user_id, userId)));

    if (!record) {
      throw new NotFoundException('Video not found or access denied');
    }

    return this.serializeVideo(record);
  }

  /**
   * Delete video with atomic playlist count decrement and quota release
   */
  async deleteVideo(
    userId: string,
    videoId: string,
  ): Promise<{ success: boolean; id: string }> {
    if (!userId) {
      throw new UnauthorizedException('Authentication required');
    }

    return this.uploadTransaction(async (tx) => {
      const record = await this.lockVideo(tx, userId, videoId);
      const [membership] = await tx
        .select()
        .from(playlist_memberships)
        .where(eq(playlist_memberships.video_id, record.id))
        .for('update');
      if (membership && membership.playlist_id !== record.playlist_id) {
        throw new ConflictException('Playlist membership requires review');
      }

      const captured = await captureDeletion(
        tx,
        record.id,
        userId,
        !!record.playlist_id && !membership && record.status !== 'uploading',
      );
      if (!captured)
        throw new ConflictException('Storage ownership requires review');
      const [deleted] = await tx
        .delete(videos)
        .where(and(eq(videos.id, record.id), eq(videos.user_id, userId)))
        .returning({ id: videos.id });
      if (!deleted)
        throw new NotFoundException('Video not found or access denied');

      if (membership) {
        const [decremented] = await tx
          .update(playlist)
          .set({ total_videos: sql`${playlist.total_videos} - 1` })
          .where(
            and(
              eq(playlist.id, membership.playlist_id),
              eq(playlist.user_id, userId),
              gt(playlist.total_videos, 0),
            ),
          )
          .returning({ id: playlist.id });
        if (!decremented)
          throw new ConflictException('Playlist total requires review');
      }
      return { success: true, id: videoId };
    });
  }
}
