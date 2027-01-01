import { generationId, withPublication } from '../../../test/fixtures/artifact.fixture';
import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { TranscoderService } from './transcoder.service';
import { FfmpegService } from './ffmpeg.service';
import { DRIZZLE_DB } from '../../database/database.module';
import { RedisService } from '../../infra/redis/redis.service';
import { StorageService } from '../../infra/storage/storage.service';

describe('TranscoderService Real FFmpeg Pipeline', () => {
  let service: TranscoderService;
  let ffmpegService: FfmpegService;
  let mockDb: any;
  let mockRedisService: any;
  let storageService: StorageService;
  let tmpDir: string;
  let realVideoKey: string;
  let realVideoPath: string;

  beforeAll(() => {
    tmpDir = path.join(os.tmpdir(), `vedora-transcoder-e2e-${Date.now()}`);
    fs.mkdirSync(tmpDir, { recursive: true });

    // Create objects storage directory
    const objectsDir = path.join(process.cwd(), 'storage_local', 'objects');
    fs.mkdirSync(objectsDir, { recursive: true });

    realVideoKey = `raw/test-bucket/${Date.now()}-real-sample.mp4`;
    realVideoPath = path.join(objectsDir, realVideoKey.replace(/[/\\]/g, '_'));

    // Synthesize real 1-second 640x360 test video into local storage
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const ffmpeg = require('@ffmpeg-installer/ffmpeg');
      cp.execFileSync(ffmpeg.path, [
        '-y',
        '-f',
        'lavfi',
        '-i',
        'testsrc=duration=1:size=640x360:rate=30',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=1000:duration=1',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        realVideoPath,
      ]);
    } catch (err: unknown) {
      console.warn('Could not generate sample video for e2e test:', err);
    }
  });

  afterAll(() => {
    try {
      if (fs.existsSync(tmpDir)) {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
      if (fs.existsSync(realVideoPath)) {
        fs.unlinkSync(realVideoPath);
      }
    } catch {
      // Best effort cleanup
    }
  });

  beforeEach(async () => {
    mockDb = {
      update: jest.fn().mockReturnThis(),
      set: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      returning: jest.fn().mockImplementation(() =>
        Promise.resolve([
          {
            storageKey: realVideoKey,
            resolutions: ['720p', '360p'],
            duration: 10,
            id: 'test-video-id-01',
            attempt: 1,
          },
        ]),
      ),
      select: jest.fn().mockReturnThis(),
      from: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      limit: jest.fn().mockImplementation((n?: number) => {
        if (n === 1) {
          return Promise.resolve([
            {
              id: 'test-video-id-01',
              user_id: 'user_1',
              status: 'uploaded',
              attempt: 1,
              master_m3u8_key: null,
              transcoded_size: null,
            },
          ]);
        }
        return Promise.resolve([]);
      }),
    };

    const inMemoryLocks = new Map<string, string>();
    mockRedisService = {
      rpush: jest.fn().mockResolvedValue(1),
      lpop: jest.fn().mockResolvedValue(null),
      rpoplpush: jest.fn().mockResolvedValue(null),
      lrem: jest.fn().mockResolvedValue(1),
      lrange: jest.fn().mockResolvedValue([]),
      ltrim: jest.fn().mockResolvedValue(true),
      llen: jest.fn().mockResolvedValue(0),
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
      del: jest.fn().mockImplementation((k: string) => {
        inMemoryLocks.delete(k);
        return Promise.resolve(1);
      }),
      get: jest.fn().mockImplementation((k: string) => {
        return Promise.resolve(inMemoryLocks.get(k) || null);
      }),
      set: jest.fn().mockResolvedValue(true),
      isHealthy: jest.fn().mockReturnValue(true),
      ping: jest.fn().mockResolvedValue(true),
      hset: jest.fn().mockResolvedValue(true),
      hgetall: jest.fn().mockResolvedValue({}),
      hdel: jest.fn().mockResolvedValue(true),
    };

    const mockConfigService = {
      get: jest.fn((key: string, defaultVal?: any) => {
        if (key === 'transcoder.webhookSecret')
          return 'test_webhook_secret_key_32chars!';
        if (key === 'port') return 8080;
        return defaultVal;
      }),
    };

    withPublication(mockDb);
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TranscoderService,
        FfmpegService,
        StorageService,
        { provide: DRIZZLE_DB, useValue: mockDb },
        { provide: RedisService, useValue: mockRedisService },
        { provide: ConfigService, useValue: mockConfigService },
      ],
    }).compile();

    service = module.get<TranscoderService>(TranscoderService);
    ffmpegService = module.get<FfmpegService>(FfmpegService);
    storageService = module.get<StorageService>(StorageService);
  });

  it('should process a real uploaded video file into HLS playlists and segments', async () => {
    if (!fs.existsSync(realVideoPath)) return;

    const uploadedBuffers: Record<string, Buffer> = {};
    jest
      .spyOn(storageService, 'putArtifact')
      .mockImplementation(async (_origin, key, buf) => {
        uploadedBuffers[key] = buf;
      });

    await service.executeTranscoding({
      videoId: 'test-video-id-01',
      attempt: 1,
      jobId: 'vdr_job_test-video-id-01_1',
      userId: 'user-01',
      storageKey: realVideoKey,
      resolutions: ['720p', '360p'],
      title: 'Real Sample Video',
      slug: 'real-sample-video',
      duration: 1,
    });

    // 1. Verify status transitions
    expect(mockDb.update).toHaveBeenCalled();
    expect(mockDb.set).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'ready',
        master_m3u8_key: `videos/test-video-id-01/${generationId}/master.m3u8`,
      }),
    );

    // 2. Verify master manifest was uploaded and valid
    expect(uploadedBuffers[`videos/test-video-id-01/${generationId}/master.m3u8`]).toBeDefined();
    const masterText = uploadedBuffers[
      `videos/test-video-id-01/${generationId}/master.m3u8`
    ].toString('utf8');
    expect(masterText).toContain('#EXTM3U');
    expect(masterText).toContain('360p/index.m3u8');
    // 720p should not be present because source is 640x360 (no upscaling)
    expect(masterText).not.toContain('720p/index.m3u8');

    // 3. Verify variant playlist was uploaded
    expect(
      uploadedBuffers[`videos/test-video-id-01/${generationId}/360p/index.m3u8`],
    ).toBeDefined();
    const variantText = uploadedBuffers[
      `videos/test-video-id-01/${generationId}/360p/index.m3u8`
    ].toString('utf8');
    expect(variantText).toContain('#EXT-X-TARGETDURATION');
    expect(variantText).toContain('segment_000.ts');

    // 4. Verify actual .ts segment was uploaded
    expect(
      uploadedBuffers[`videos/test-video-id-01/${generationId}/360p/segment_000.ts`],
    ).toBeDefined();
    expect(
      uploadedBuffers[`videos/test-video-id-01/${generationId}/360p/segment_000.ts`].length,
    ).toBeGreaterThan(0);
  });

  it('should mark video as failed and release lock when given a non-existent or corrupt file', async () => {
    mockDb.returning.mockResolvedValueOnce([{ id: 'corrupt-vid-id', storageKey: 'raw/non-existent-video.mp4', resolutions: ['720p'], duration: 1 }]);
    await expect(
      service.executeTranscoding({
        videoId: 'corrupt-vid-id',
        attempt: 1,
        jobId: 'vdr_job_corrupt-vid-id_1',
        userId: 'user-01',
        storageKey: 'raw/non-existent-video.mp4',
        resolutions: ['720p'],
        title: 'Corrupt Video',
        slug: 'corrupt-video',
        duration: 0,
      }),
    ).rejects.toThrow();

    // Verify video was marked failed
    expect(mockDb.set).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'failed',
      }),
    );

    // Verify lock was released
    expect(
      mockRedisService.releaseLock.mock.calls.length > 0 ||
        mockRedisService.del.mock.calls.length > 0,
    ).toBe(true);
  });

  it('should mark video failed, never mark ready, and sanitize error if storage upload fails', async () => {
    if (!fs.existsSync(realVideoPath)) return;

    jest
      .spyOn(storageService, 'putArtifact')
      .mockRejectedValueOnce(
        new Error('Upload failed to C:\\vedora\\secrets\\bucket_token.key'),
      );

    await expect(
      service.executeTranscoding({
        videoId: 'upload-fail-vid',
        attempt: 1,
        jobId: 'vdr_job_upload-fail-vid_1',
        userId: 'user-01',
        storageKey: realVideoKey,
        resolutions: ['360p'],
        title: 'Upload Fail Video',
        slug: 'upload-fail-video',
        duration: 1,
      }),
    ).rejects.toThrow();

    // Verify video was marked failed
    expect(mockDb.set).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'failed',
      }),
    );

    // Verify sanitized error message
    const sanitized = service.sanitizeErrorMessage(
      'Upload failed to C:\\vedora\\secrets\\bucket_token.key with token=xyz123',
    );
    expect(sanitized).not.toContain('C:\\vedora');
    expect(sanitized).not.toContain('xyz123');
    expect(sanitized).toContain('[redacted');
  });

  it('should skip duplicate concurrent worker when distributed lock is held', async () => {
    mockRedisService.setnxWithExpiry.mockResolvedValueOnce(false);
    mockDb.update.mockClear();

    await service.executeTranscoding({
      videoId: 'concurrent-vid',
      attempt: 1,
      jobId: 'vdr_job_concurrent-vid_1',
      userId: 'user-01',
      storageKey: realVideoKey,
      resolutions: ['360p'],
      title: 'Concurrent Video',
      slug: 'concurrent-video',
      duration: 1,
    });

    // Should return early and not update database to processing or ready
    expect(mockDb.update).not.toHaveBeenCalled();
  });

  it('should release lock using token-verified releaseLock on completion', async () => {
    if (!fs.existsSync(realVideoPath)) return;

    jest
      .spyOn(storageService, 'putArtifact')
      .mockResolvedValue(undefined);

    await service.executeTranscoding({
      videoId: 'lock-test-vid',
      attempt: 1,
      jobId: 'vdr_job_lock-test-vid_1',
      userId: 'user-01',
      storageKey: realVideoKey,
      resolutions: ['360p'],
      title: 'Lock Test',
      slug: 'lock-test',
      duration: 1,
    });

    expect(mockRedisService.releaseLock).toHaveBeenCalledWith(
      'vedora:transcode:lock:lock-test-vid',
      expect.any(String),
    );
  });

  it('should recover stranded jobs in processing status when no active lock exists', async () => {
    mockDb.limit
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          id: 'stranded-vid-99',
          status: 'processing',
          attempt: 3,
          cycle_attempt: 3,
          updated_at: new Date(Date.now() - 3600000), // 1 hour old
        },
      ]);
    mockRedisService.get.mockResolvedValueOnce(null); // No active Redis lock

    const recovered = await service.recoverStuckJobs(15 * 60 * 1000);

    expect(recovered).toContain('stranded-vid-99');
    expect(mockDb.set).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'failed',
      }),
    );
  });
});
