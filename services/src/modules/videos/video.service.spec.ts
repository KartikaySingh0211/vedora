import { createHash } from 'node:crypto';
import * as sessions from './upload-session.store';
import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { VideoService } from './video.service';
import { TranscoderService } from '../transcoder/transcoder.service';
import { StorageService } from '../../infra/storage/storage.service';
import { DRIZZLE_DB } from '../../database/database.module';

describe('VideoService', () => {
  let service: VideoService;

  const mockStorageService = {
    getDefaultBucketId: jest.fn().mockReturnValue('bucket-uuid-123'),
    isR2Enabled: jest.fn().mockReturnValue(true),
    createUpload: jest.fn().mockResolvedValue('vdr_upl_1'),
    refreshUpload: jest.fn(async ({ key }: { key: string }) => ({
      objectId: 'vdr_obj_1',
      key,
      uploadId: 'vdr_upl_1',
      partSize: 5242880,
      parts: [{ partNumber: 1, url: 'https://storage.vedora.test/part1' }],
    })),
    verifyUploadParts: jest.fn(),
    finalizeUpload: jest.fn(),
  };

  const mockTranscoderService = {
    enqueueTranscodeJob: jest.fn().mockResolvedValue(true),
  };

  const sampleDbVideo = {
    id: 'vid-uuid-1',
    user_id: 'user_1',
    playlist_id: 'playlist-1',
    title: 'Intro Video',
    slug: 'intro-video',
    description: 'A great intro',
    tags: ['welcome'],
    storage_key: 'raw/bucket/test.mp4',
    bucket_id: 'bucket-uuid-123',
    attempt: 0,
    size: 1000n,
    estimated_transcoded_size: 70000000n,
    duration: 0,
    status: 'uploading' as const,
    resolutions: ['720p'],
    thumbnail_url: null,
    generate_subtitles: false,
    include_watermark: false,
    master_m3u8_key: null,
    created_at: new Date(),
    updated_at: new Date(),
  };

  const receipt = {
    uploadId: 'vdr_upl_1',
    parts: [{ PartNumber: 1, ETag: 'etag1' }],
  };
  const session = {
    video_id: sampleDbVideo.id,
    user_id: 'user_1',
    backend: 'r2',
    bucket: sampleDbVideo.bucket_id,
    object_key: sampleDbVideo.storage_key,
    expected_size: sampleDbVideo.size,
    provider_upload_id: receipt.uploadId,
    version: 2,
    legacy: false,
    completion_digest: createHash('sha256')
      .update(JSON.stringify([120, [[1, 'etag1']]]))
      .digest('hex'),
  } as sessions.UploadSession;

  afterEach(() => {
    jest.restoreAllMocks();
  });
  const mockTx = {
    for: jest.fn(),
    execute: jest.fn().mockResolvedValue({ rows: [] }),
    select: jest.fn().mockReturnThis(),
    from: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    insert: jest.fn().mockReturnThis(),
    values: jest.fn().mockReturnThis(),
    returning: jest.fn(),
    update: jest.fn().mockReturnThis(),
    set: jest.fn().mockReturnThis(),
    delete: jest.fn().mockReturnThis(),
  };

  const mockDb = {
    transaction: jest
      .fn()
      .mockImplementation((cb: (tx: any) => Promise<any>) => cb(mockTx)),
    select: jest.fn().mockReturnThis(),
    from: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    limit: jest.fn().mockResolvedValue([]),
    update: jest.fn().mockReturnThis(),
    set: jest.fn().mockReturnThis(),
    returning: jest.fn().mockResolvedValue([]),
    orderBy: jest.fn().mockResolvedValue([]),
    delete: jest.fn().mockReturnThis(),
  };

  beforeEach(async () => {
    jest.clearAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        VideoService,
        {
          provide: DRIZZLE_DB,
          useValue: mockDb,
        },
        {
          provide: StorageService,
          useValue: mockStorageService,
        },
        {
          provide: TranscoderService,
          useValue: mockTranscoderService,
        },
      ],
    }).compile();

    service = module.get<VideoService>(VideoService);
  });

  describe('initVideo', () => {
    it('should throw UnauthorizedException if userId is missing', async () => {
      await expect(
        service.initVideo('', {
          title: 'Test',
          slug: 'test',
          size: 1000,
        }),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('should reject upload if storage quota is exceeded', async () => {
      // Return active videos using 600 GiB exceeding 500 GiB cap
      mockTx.where.mockResolvedValueOnce([
        { size: 500000000000n, estimatedTranscodedSize: 100000000000n }, // 600 billion bytes > 536.8 billion bytes (500 GiB)
      ]);

      await expect(
        service.initVideo('user_1', {
          title: 'Big Video',
          slug: 'big-video',
          size: 200000000,
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('should reject if requested playlist is not owned by user', async () => {
      mockTx.where
        .mockResolvedValueOnce([]) // empty active videos
        .mockResolvedValueOnce([]); // empty playlist lookup (not found)

      await expect(
        service.initVideo('user_1', {
          title: 'Video',
          slug: 'video',
          size: 1000,
          playlistId: 'playlist-fake',
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects malformed keys before reserving storage', async () => {
      for (const key of ['', ' ', 'x,y', 'x'.repeat(256)]) {
        await expect(
          service.initVideo(
            'user_1',
            { title: 'Video', slug: 'video', size: 1 },
            key,
          ),
        ).rejects.toThrow(BadRequestException);
      }
      expect(mockDb.transaction).not.toHaveBeenCalled();
    });

    it('should create video record with uploading status and return upload credentials', async () => {
      mockTx.where.mockResolvedValueOnce([]); // active videos
      const row = { ...sampleDbVideo, size: 100000000n };
      mockTx.values.mockImplementationOnce((value) => {
        row.storage_key = value.storage_key;
        return mockTx;
      });
      mockTx.returning.mockResolvedValueOnce([row]);
      mockTx.for.mockResolvedValue([row]);
      jest.spyOn(sessions, 'reserveUpload').mockResolvedValue('created');
      jest.spyOn(sessions, 'claimUpload').mockResolvedValue(1);
      jest.spyOn(sessions, 'bindUpload').mockResolvedValue(true);
      jest.spyOn(sessions, 'findSession').mockImplementation(async () => ({
        ...session,
        object_key: row.storage_key,
        expected_size: row.size,
        completion_digest: null,
      }));

      const result = await service.initVideo('user_1', {
        title: 'Intro Video',
        slug: 'intro-video',
        size: 100000000,
      });

      expect(result.video.id).toBe('vid-uuid-1');
      expect(result.video.status).toBe('uploading');
      expect(result.uploadData.uploadId).toBe('vdr_upl_1');
      expect(result.bucketId).toBe('bucket-uuid-123');
    });
  });

  describe('completeVideo', () => {
    beforeEach(() => {
      mockTx.for.mockReset().mockResolvedValue([sampleDbVideo]);
      jest.spyOn(sessions, 'findSession').mockResolvedValue(session);
      jest.spyOn(sessions, 'claimUpload').mockResolvedValue(3);
      jest.spyOn(sessions, 'closeUpload').mockResolvedValue(true);
      jest.spyOn(sessions, 'releaseCompletion').mockResolvedValue(undefined);
      jest.spyOn(sessions, 'recordMembership').mockResolvedValue(true);
    });

    it('should throw UnauthorizedException if userId is empty', async () => {
      await expect(
        service.completeVideo('', {
          ...receipt,
          videoId: 'vid-1',
          storageKey: 'key',
          duration: 10,
        }),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('should throw NotFoundException if video is not found', async () => {
      mockTx.for.mockResolvedValueOnce([]);
      await expect(
        service.completeVideo('user_1', {
          ...receipt,
          videoId: 'vid-missing',
          storageKey: 'key',
          duration: 10,
        }),
      ).rejects.toThrow(NotFoundException);
    });

    it('should return already completed video idempotently without error', async () => {
      const completedVideo = { ...sampleDbVideo, status: 'uploaded' as const };
      mockTx.for.mockResolvedValueOnce([completedVideo]);
      jest
        .mocked(sessions.findSession)
        .mockResolvedValueOnce({ ...session, closed_at: new Date() });

      const result = await service.completeVideo('user_1', {
        ...receipt,
        videoId: 'vid-uuid-1',
        storageKey: 'raw/bucket/test.mp4',
        duration: 120,
      });

      expect(result.status).toBe('uploaded');
    });

    it('should reject if storage key does not match initialized key', async () => {
      mockTx.for.mockResolvedValueOnce([sampleDbVideo]);

      await expect(
        service.completeVideo('user_1', {
          ...receipt,
          videoId: 'vid-uuid-1',
          storageKey: 'tampered-key.mp4',
          duration: 120,
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('should reject when duplicate part numbers are provided in completeVideo', async () => {
      mockTx.for.mockResolvedValueOnce([sampleDbVideo]);

      await expect(
        service.completeVideo('user_1', {
          ...receipt,
          videoId: 'vid-uuid-1',
          storageKey: 'raw/bucket/test.mp4',
          duration: 120,
          parts: [
            { PartNumber: 1, ETag: 'etag1' },
            { PartNumber: 1, ETag: 'etag2' },
          ],
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('should reject when a part has an empty or invalid ETag', async () => {
      mockTx.for.mockResolvedValueOnce([sampleDbVideo]);

      await expect(
        service.completeVideo('user_1', {
          ...receipt,
          videoId: 'vid-uuid-1',
          storageKey: 'raw/bucket/test.mp4',
          duration: 120,
          parts: [{ PartNumber: 1, ETag: '   ' }],
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('should reject and abort when storageService.finalizeUpload fails', async () => {
      mockTx.for.mockResolvedValueOnce([sampleDbVideo]);
      mockStorageService.finalizeUpload.mockRejectedValueOnce(
        new Error('Cloudflare R2 multipart completion failed: InvalidPart'),
      );

      await expect(
        service.completeVideo('user_1', {
          ...receipt,
          videoId: 'vid-uuid-1',
          storageKey: 'raw/bucket/test.mp4',
          duration: 120,
          parts: [{ PartNumber: 1, ETag: 'etag1' }],
        }),
      ).rejects.toMatchObject({ status: 503 });
      expect(mockStorageService.finalizeUpload).toHaveBeenCalledTimes(1);
      expect(sessions.releaseCompletion).toHaveBeenCalledTimes(1);
      expect(mockTranscoderService.enqueueTranscodeJob).not.toHaveBeenCalled();
    });

    it('should update video to uploaded status and atomically increment playlist count', async () => {
      mockTx.for.mockResolvedValueOnce([sampleDbVideo]);
      const updatedDbVideo = {
        ...sampleDbVideo,
        status: 'uploaded' as const,
        duration: 120,
        attempt: 1,
        cycle_attempt: 1,
      };
      mockTx.returning
        .mockResolvedValueOnce([updatedDbVideo])
        .mockResolvedValueOnce([{ id: sampleDbVideo.playlist_id }]);

      const result = await service.completeVideo('user_1', {
        ...receipt,
        videoId: 'vid-uuid-1',
        storageKey: 'raw/bucket/test.mp4',
        duration: 120,
      });

      expect(result.status).toBe('uploaded');
      expect(result.duration).toBe(120);
      expect(sessions.recordMembership).toHaveBeenCalledWith(
        mockTx,
        sampleDbVideo.id,
        sampleDbVideo.playlist_id,
      );
      expect(mockTx.set).toHaveBeenCalledWith({
        total_videos: expect.anything(),
      });
      expect(sessions.closeUpload).toHaveBeenCalledWith(
        mockTx,
        sampleDbVideo.id,
        3,
      );
    });
  });

  describe('listVideos', () => {
    it('should list only videos belonging to the authenticated user', async () => {
      mockDb.orderBy.mockResolvedValueOnce([sampleDbVideo]);

      const results = await service.listVideos('user_1');
      expect(results.length).toBe(1);
      expect(results[0].title).toBe('Intro Video');
    });
  });

  describe('getVideo', () => {
    it('should return video when owned by user', async () => {
      mockDb.where.mockResolvedValueOnce([sampleDbVideo]);
      const result = await service.getVideo('user_1', 'vid-uuid-1');
      expect(result.id).toBe('vid-uuid-1');
    });

    it('should throw NotFoundException if video does not exist or belongs to another user', async () => {
      mockDb.where.mockResolvedValueOnce([]);
      await expect(service.getVideo('user_1', 'vid-other')).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('deleteVideo', () => {
    it('should delete video and decrement playlist count if uploaded', async () => {
      const uploadedVideo = { ...sampleDbVideo, status: 'uploaded' as const };
      mockTx.for
        .mockResolvedValueOnce([uploadedVideo])
        .mockResolvedValueOnce([{ playlist_id: uploadedVideo.playlist_id }]);
      mockTx.returning
        .mockResolvedValueOnce([{ id: uploadedVideo.id }])
        .mockResolvedValueOnce([{ id: uploadedVideo.playlist_id }]);

      const result = await service.deleteVideo('user_1', 'vid-uuid-1');
      expect(result.success).toBe(true);
      expect(result.id).toBe('vid-uuid-1');
      expect(mockTx.update).toHaveBeenCalledTimes(1);
      expect(mockTx.returning.mock.invocationCallOrder[0]).toBeLessThan(
        mockTx.update.mock.invocationCallOrder[0],
      );
    });

    it('does not decrement when the owner-scoped delete returns no row', async () => {
      mockTx.for
        .mockResolvedValueOnce([{ ...sampleDbVideo, status: 'failed' }])
        .mockResolvedValueOnce([{ playlist_id: sampleDbVideo.playlist_id }]);
      mockTx.returning.mockResolvedValueOnce([]);
      await expect(
        service.deleteVideo('user_1', sampleDbVideo.id),
      ).rejects.toThrow(NotFoundException);
      expect(mockTx.update).not.toHaveBeenCalled();
    });

    it('refuses a mismatched membership before deleting evidence', async () => {
      mockTx.for
        .mockResolvedValueOnce([sampleDbVideo])
        .mockResolvedValueOnce([{ playlist_id: 'other' }]);
      await expect(
        service.deleteVideo('user_1', sampleDbVideo.id),
      ).rejects.toMatchObject({ status: 409 });
      expect(mockTx.delete).not.toHaveBeenCalled();
      expect(mockTx.update).not.toHaveBeenCalled();
    });

    it('should throw NotFoundException if video to delete is not found', async () => {
      mockTx.for.mockResolvedValueOnce([]);
      await expect(
        service.deleteVideo('user_1', 'vid-missing'),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe('retryTranscode', () => {
    function lockedFailure(failed: { id: string }) {
      mockTx.for.mockResolvedValueOnce([failed]);
      mockTx.where.mockReturnValueOnce(mockTx).mockResolvedValueOnce([]);
    }

    it('declines a missing retry source before writes or dispatch', async () => {
      mockTx.for.mockResolvedValueOnce([
        { ...sampleDbVideo, status: 'failed', attempt: 1, storage_key: ' ' },
      ]);
      await expect(
        service.retryTranscode(sampleDbVideo.id, 'user_1'),
      ).rejects.toThrow(/source/i);
      expect(mockTx.update).not.toHaveBeenCalled();
      expect(mockTranscoderService.enqueueTranscodeJob).not.toHaveBeenCalled();
    });

    it('should throw NotFoundException if video does not exist or belongs to another user', async () => {
      mockTx.for.mockResolvedValueOnce([]);
      await expect(
        service.retryTranscode('vid-missing', 'user_1'),
      ).rejects.toThrow(NotFoundException);
    });

    it('should throw BadRequestException if video status is not failed', async () => {
      mockTx.for.mockResolvedValueOnce([
        { ...sampleDbVideo, status: 'ready' },
      ]);
      await expect(
        service.retryTranscode('vid-uuid-1', 'user_1'),
      ).rejects.toThrow(BadRequestException);
    });

    it('does not resolve an open letter or publish when another retry wins', async () => {
      const failed = { ...sampleDbVideo, status: 'failed', attempt: 6 };
      lockedFailure(failed);
      mockTx.returning.mockResolvedValueOnce([]);
      await expect(service.retryTranscode(failed.id, failed.user_id)).rejects.toThrow(
        BadRequestException,
      );
      expect(mockTx.update).toHaveBeenCalledTimes(1);
      expect(mockTranscoderService.enqueueTranscodeJob).not.toHaveBeenCalled();
    });

    it('publishes the current source and fresh identity only after resolution', async () => {
      const failed = { ...sampleDbVideo, status: 'failed', attempt: 6 };
      const replacement = {
        ...failed,
        attempt: 7,
        cycle_attempt: 1,
        status: 'uploaded',
        storage_key: 'current-source.mp4',
        last_error: null,
      };
      lockedFailure(failed);
      mockTx.returning
        .mockResolvedValueOnce([replacement])
        .mockResolvedValueOnce([{ id: failed.id }]);
      await service.retryTranscode(failed.id, failed.user_id);
      expect(mockTx.set).toHaveBeenLastCalledWith({
        resolved_at: expect.anything(),
        replacement_attempt: 7,
      });
      expect(mockTranscoderService.enqueueTranscodeJob).toHaveBeenCalledWith(
        expect.objectContaining({ storageKey: replacement.storage_key, attempt: 7 }),
      );
      expect(mockTx.returning.mock.invocationCallOrder[1]).toBeLessThan(
        mockTranscoderService.enqueueTranscodeJob.mock.invocationCallOrder[0],
      );
    });

    it('does not publish if resolving the terminal attempt fails', async () => {
      const failed = { ...sampleDbVideo, status: 'failed', attempt: 3 };
      lockedFailure(failed);
      mockTx.returning
        .mockResolvedValueOnce([{ ...failed, status: 'uploaded', attempt: 4 }])
        .mockRejectedValueOnce(new Error('resolution unavailable'));
      await expect(service.retryTranscode(failed.id, failed.user_id)).rejects.toThrow(
        'resolution unavailable',
      );
      expect(mockTranscoderService.enqueueTranscodeJob).not.toHaveBeenCalled();
    });

    it('should reset video status to uploaded and enqueue the next attempt with a fresh budget', async () => {
      const failedVideo = { ...sampleDbVideo, status: 'failed' as const, attempt: 3, cycle_attempt: 3 };
      const resetVideo = {
        ...failedVideo,
        status: 'uploaded' as const,
        enqueue_state: 'pending' as const,
        attempt: 4,
        cycle_attempt: 1,
        last_error: null,
      };

      lockedFailure(failedVideo);
      mockTx.returning.mockResolvedValueOnce([resetVideo]).mockResolvedValueOnce([]);
      expect(mockTranscoderService.enqueueTranscodeJob).not.toHaveBeenCalled();

      const result = await service.retryTranscode('vid-uuid-1', 'user_1');
      expect(result.id).toBe('vid-uuid-1');
      expect(mockDb.transaction).toHaveBeenCalledTimes(1);
      expect(mockTx.set).toHaveBeenLastCalledWith({
        resolved_at: expect.anything(),
        replacement_attempt: 4,
      });
      expect(mockTranscoderService.enqueueTranscodeJob).toHaveBeenCalledWith(
        expect.objectContaining({
          videoId: 'vid-uuid-1',
          attempt: 4,
        }),
      );
    });
  });
});
