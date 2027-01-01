import { generationId, renderFixture, withPublication } from '../../../test/fixtures/artifact.fixture';
/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return */
import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { Logger, UnauthorizedException } from '@nestjs/common';
import * as crypto from 'crypto';
import * as fs from 'fs';
import { TranscoderService, RENDITION_LADDER } from './transcoder.service';
import { FfmpegService } from './ffmpeg.service';
import { DRIZZLE_DB } from '../../database/database.module';
import { RedisService } from '../../infra/redis/redis.service';
import { StorageService, StorageTransferError } from '../../infra/storage/storage.service';

describe('TranscoderService', () => {
  let service: TranscoderService;
  let mockDb: any;
  let mockRedisService: any;
  let mockStorageService: any;
  let mockConfigService: any;
  let mockFfmpegService: any;

  const testSecret = 'test_webhook_secret_key_32chars!';

  beforeEach(async () => {
    mockDb = {
      update: jest.fn().mockReturnThis(),
      set: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      returning: jest.fn().mockResolvedValue([
        {
          storageKey: 'videos/vid-123/raw.mp4',
          resolutions: ['720p', '360p'],
          duration: 10,
          id: '00000000-0000-0000-0000-000000000001',
          attempt: 1,
        },
      ]),
      select: jest.fn().mockReturnThis(),
      from: jest.fn().mockReturnThis(),
      limit: jest.fn().mockResolvedValue([
        {
          id: '00000000-0000-0000-0000-000000000001',
          user_id: 'user_1',
          status: 'processing', legacy_callback_attempt: 1, attempt: 1,
          master_m3u8_key: null,
          transcoded_size: null,
        },
      ]),
    };

    const inMemoryLocks = new Map<string, string>();
    mockRedisService = {
      isHealthy: jest.fn().mockReturnValue(true),
      ping: jest.fn().mockResolvedValue(true),
      get: jest.fn().mockImplementation((k: string) => {
        return Promise.resolve(inMemoryLocks.get(k) || null);
      }),
      set: jest.fn().mockResolvedValue(true),
      del: jest.fn().mockImplementation((k: string) => {
        inMemoryLocks.delete(k);
        return Promise.resolve(1);
      }),
      setnxWithExpiry: jest
        .fn()
        .mockImplementation((k: string, v: string) => {
          inMemoryLocks.set(k, v);
          return Promise.resolve(true);
        }),
      releaseLock: jest
        .fn()
        .mockImplementation((k: string, v: string) => {
          if (inMemoryLocks.get(k) === v) inMemoryLocks.delete(k);
          return Promise.resolve(true);
        }),
      renewLock: jest.fn().mockResolvedValue(true),
      hset: jest.fn().mockResolvedValue(true),
      hgetall: jest.fn().mockResolvedValue({}),
      hdel: jest.fn().mockResolvedValue(true),
      rpush: jest.fn().mockResolvedValue(1),
      lpop: jest.fn().mockResolvedValue(null),
      lrange: jest.fn().mockResolvedValue([]),
      ltrim: jest.fn().mockResolvedValue(true),
      llen: jest.fn().mockResolvedValue(0),
      rpoplpush: jest.fn().mockResolvedValue(null),
      lrem: jest.fn().mockResolvedValue(1),
    };

    mockStorageService = {
      downloadObjectToFile: jest
        .fn()
        .mockImplementation(async (key: string, filePath: string) => {
          fs.writeFileSync(filePath, 'dummy content');
          return true;
        }),
      artifactOrigin:jest.fn(()=>({backend:'local',bucket:'vedora-local'})),
      putArtifact:jest.fn().mockResolvedValue(undefined),
      uploadDirectBuffer: jest
        .fn()
        .mockResolvedValue({ success: true, key: 'test-key' }),
      getDefaultBucketId: jest.fn().mockReturnValue('bucket-1'),
      getPublicUrl: jest.fn((key: string) => `https://cdn.vedora.com/${key}`),
    };

    mockConfigService = {
      get: jest.fn((key: string, defaultVal?: any) => {
        if (
          key === 'transcoder.webhookSecret' ||
          key === 'apiKeyDigestSecret'
        ) {
          return testSecret;
        }
        return defaultVal;
      }),
    };

    mockFfmpegService = {
      terminateActiveProcess: jest.fn().mockResolvedValue(true),
      probeMedia: jest.fn().mockResolvedValue({
        duration: 20,
        width: 1280,
        height: 720,
        fps: 30,
        hasVideo: true,
        hasAudio: true,
      }),
      selectRenditions: jest.fn().mockReturnValue([
        {
          name: '720p',
          width: 1280,
          height: 720,
          videoBitrateKbps: 2800,
          audioBitrateKbps: 128,
          fps: 30,
          segmentDurationSec: 4,
        },
      ]),
      transcodeToHls: jest.fn().mockImplementation(renderFixture),
    };

    withPublication(mockDb);
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TranscoderService,
        { provide: DRIZZLE_DB, useValue: mockDb },
        { provide: RedisService, useValue: mockRedisService },
        { provide: StorageService, useValue: mockStorageService },
        { provide: ConfigService, useValue: mockConfigService },
        { provide: FfmpegService, useValue: mockFfmpegService },
      ],
    }).compile();

    service = module.get<TranscoderService>(TranscoderService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('Rendition Ladder', () => {
    it('should define specifications for 360p, 480p, 720p, and 1080p', () => {
      expect(RENDITION_LADDER['360p']).toEqual({
        name: '360p',
        width: 640,
        height: 360,
        videoBitrateKbps: 800,
        audioBitrateKbps: 96,
        fps: 30,
        segmentDurationSec: 4,
      });

      expect(RENDITION_LADDER['720p'].width).toBe(1280);
      expect(RENDITION_LADDER['720p'].videoBitrateKbps).toBe(2800);
      expect(RENDITION_LADDER['1080p'].fps).toBe(60);
      expect(RENDITION_LADDER['1080p'].videoBitrateKbps).toBe(5000);
    });
  });

  describe('Manifest Generation', () => {
    it('should generate a valid HLS Master playlist with bandwidth and stream info', () => {
      const manifest = service.generateMasterPlaylist('vid-123', [
        '360p',
        '720p',
      ]);
      expect(manifest).toContain('#EXTM3U');
      expect(manifest).toContain('#EXT-X-VERSION:3');
      expect(manifest).toContain('RESOLUTION=640x360');
      expect(manifest).toContain('360p/index.m3u8');
      expect(manifest).toContain('RESOLUTION=1280x720');
      expect(manifest).toContain('720p/index.m3u8');
    });

    it('should generate a valid HLS Variant playlist with target duration and segments', () => {
      const variant = service.generateVariantPlaylist('720p', 12);
      expect(variant).toContain('#EXTM3U');
      expect(variant).toContain('#EXT-X-TARGETDURATION:4');
      expect(variant).toContain('segment_000.ts');
      expect(variant).toContain('segment_001.ts');
      expect(variant).toContain('segment_002.ts');
      expect(variant).toContain('#EXT-X-ENDLIST');
    });
  });

  describe('Job Enqueueing and Execution', () => {
    it('should push job data to Redis queue on enqueue', async () => {
      await service.enqueueTranscodeJob({
        videoId: 'vid-123',
        userId: 'user-1',
        storageKey: 'videos/vid-123/raw.mp4',
        resolutions: ['720p'],
        title: 'Test Video',
        slug: 'test-video',
        duration: 30,
      });

      expect(mockRedisService.rpush).toHaveBeenCalledWith(
        'vedora:transcode:queue',
        expect.stringContaining('vid-123'),
      );
    });

    it('should execute transcoding, upload manifests, and set status to ready', async () => {
      await service.executeTranscoding({
        videoId: 'vid-123',
        attempt: 1,
        jobId: 'vdr_job_vid-123_1',
        userId: 'user-1',
        storageKey: 'videos/vid-123/raw.mp4',
        resolutions: ['720p'],
        title: 'Test Video',
        slug: 'test-video',
        duration: 20,
      });

      // Check DB update called twice: once for processing, once for ready
      expect(mockDb.update).toHaveBeenCalledTimes(2);
      expect(mockDb.set).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'ready',
          master_m3u8_key: `videos/vid-123/${generationId}/master.m3u8`,
        }),
      );
      expect(mockStorageService.uploadDirectBuffer).not.toHaveBeenCalled();
      expect(mockStorageService.putArtifact.mock.calls.map((args:unknown[])=>args[1])).toEqual(
        ['720p/segment_000.ts','720p/index.m3u8','master.m3u8'].map(name=>'videos/vid-123/'+generationId+'/'+name)
      );
    });
  });

  describe('Failure handling before scheduling is activated', () => {
    const delivery = JSON.stringify({
      videoId: 'vid-123',
      attempt: 1,
      jobId: 'vdr_job_vid-123_1',
      storageKey: 'raw.mp4',
      resolutions: ['720p'],
    });

    afterEach(() => jest.restoreAllMocks());

    it('records a bounded terminal summary without enqueuing a transient retry', async () => {
      mockRedisService.rpoplpush.mockResolvedValueOnce(delivery);
      mockStorageService.downloadObjectToFile.mockRejectedValueOnce(
        new StorageTransferError('timeout'),
      );
      await service.processNextJob();
      expect(mockDb.set).toHaveBeenCalledTimes(2);
      expect(mockDb.set.mock.calls[1][0]).toMatchObject({
        status: 'failed',
        last_error: 'Storage request timed out',
        active_job_id: null,
        heartbeat_lease: null,
      });
      expect(mockDb.set.mock.calls[1][0]).not.toHaveProperty('attempt');
      expect(mockRedisService.rpush).not.toHaveBeenCalled();
      expect(mockRedisService.lrem).toHaveBeenCalledTimes(1);
    });

    it('never logs ownership tokens or raw transfer errors and retains the delivery on lock loss', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const errors = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      mockRedisService.rpoplpush.mockResolvedValueOnce(delivery);
      mockRedisService.get.mockResolvedValueOnce('different-holder');
      mockStorageService.downloadObjectToFile.mockRejectedValueOnce(new Error('private-marker'));
      await service.processNextJob();
      const diagnostics = JSON.stringify([warn.mock.calls, errors.mock.calls]);
      expect(diagnostics).not.toContain('private-marker');
      expect(diagnostics).not.toContain('different-holder');
      expect(diagnostics).not.toContain(mockRedisService.setnxWithExpiry.mock.calls[0][1]);
      expect(mockDb.set).toHaveBeenCalledTimes(1);
      expect(mockRedisService.lrem).not.toHaveBeenCalled();
      expect(mockRedisService.rpush).not.toHaveBeenCalled();
    });

    it('retains an uncertain ready write without attempting a failure write', async () => {
      mockRedisService.rpoplpush.mockResolvedValueOnce(delivery);
      mockDb.returning.mockResolvedValueOnce([{ id: 'vid-123', storageKey: 'raw.mp4', resolutions: ['720p'], duration: 10 }])
        .mockRejectedValueOnce(new Error('database unavailable'));
      await service.processNextJob();
      expect(mockDb.set).toHaveBeenCalledTimes(2);
      expect(mockDb.set.mock.calls[1][0].status).toBe('ready');
      expect(mockRedisService.lrem).not.toHaveBeenCalled();
      expect(mockRedisService.rpush).not.toHaveBeenCalled();
    });
  });

  describe('Webhook Verification & Handling', () => {
    const videoId = '00000000-0000-0000-0000-000000000001';
    const payloadDto = {
      videoId,
      masterKey: `videos/${videoId}/master.m3u8`,
      totalDuration: 120,
      renditions: ['720p'],
      transcodedSize: 50000000,
      status: 'completed' as const,
      attempt: 1,
    };
    const rawPayload = JSON.stringify(payloadDto);

    function createValidSignature(payload: string): string {
      return crypto
        .createHmac('sha256', testSecret)
        .update(payload)
        .digest('hex');
    }

    it('keeps signed failures terminal and excludes untrusted callback diagnostics', async () => {
      const dto = { ...payloadDto, status: 'failed' as const, errorMessage: 'ETIMEDOUT private-marker' };
      const raw = JSON.stringify(dto);
      await expect(service.handleWebhook(createValidSignature(raw), raw, dto)).resolves.toEqual({
        success: false, message: 'Transcoding failure registered',
      });
      expect(mockDb.set).toHaveBeenCalledWith(expect.objectContaining({
        status: 'failed', last_error: 'external failure',
      }));
      expect(mockRedisService.rpush).not.toHaveBeenCalled();
    });

    it('should reject webhooks with missing or invalid signature', async () => {
      await expect(
        service.handleWebhook(undefined, rawPayload, payloadDto),
      ).rejects.toThrow(UnauthorizedException);

      await expect(
        service.handleWebhook('invalid_signature', rawPayload, payloadDto),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('should accept valid signature and update video status to ready', async () => {
      const validSig = createValidSignature(rawPayload);
      const res = await service.handleWebhook(validSig, rawPayload, payloadDto);

      expect(res.success).toBe(true);
      expect(mockDb.update).toHaveBeenCalled();
      expect(mockDb.set).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'ready',
          master_m3u8_key: payloadDto.masterKey,
          duration: 120,
          transcoded_size: 50000000n,
        }),
      );
    });

    it('rejects an earlier attempt with the same ready manifest', async () => {
      mockDb.limit.mockResolvedValueOnce([
        { id: videoId, status: 'ready', attempt: 4, master_m3u8_key: payloadDto.masterKey },
      ]);
      const signature = createValidSignature(rawPayload);
      await expect(service.handleWebhook(signature, rawPayload, payloadDto))
        .resolves.toMatchObject({ success: false });
      expect(mockDb.update).not.toHaveBeenCalled();
    });

    it('should be idempotent if video is already ready', async () => {
      mockDb.limit.mockResolvedValueOnce([
        {
          id: videoId,
          user_id: 'user_1',
          attempt: 1,
          status: 'ready',
          legacy_callback_attempt: 1,
          duration:payloadDto.totalDuration,
          resolutions:payloadDto.renditions,
          transcoded_size:BigInt(payloadDto.transcodedSize),
          master_m3u8_key: payloadDto.masterKey,
        },
      ]);

      const validSig = createValidSignature(rawPayload);
      const res = await service.handleWebhook(validSig, rawPayload, payloadDto);

      expect(res.success).toBe(true);
      expect(res.message).toContain('idempotent');
    });
  });
});
