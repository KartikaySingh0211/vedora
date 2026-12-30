import { PgDialect } from 'drizzle-orm/pg-core';
import { TranscoderService } from './transcoder.service';
import { deadlineGuard, dispatchId } from './job-lifecycle';

describe('Goal 1.2 C reservation deadlines', () => {
  const originalEnv = process.env;
  afterEach(() => {
    process.env = originalEnv;
  });

  it('protects outstanding deadlines while paused and excludes ordinary rows from scheduled scans', () => {
    const dialect = new PgDialect();
    const guard = (scheduled: boolean) =>
      dialect.sqlToQuery(deadlineGuard(scheduled)!).sql;
    process.env = { ...originalEnv, TRANSCODE_RETRY_ENABLED: 'false' };
    expect(guard(false)).toMatch(/"retry_at" is null/i);
    expect(guard(false)).not.toContain('statement_timestamp');
    expect(guard(true)).toBe('false');
    process.env.TRANSCODE_RETRY_ENABLED = 'true';
    expect(guard(false)).toMatch(/"retry_at" is null or/i);
    expect(guard(true)).toMatch(/"retry_at" <= statement_timestamp\(\)/i);
    expect(guard(true)).not.toMatch(/is null/i);
  });
});

describe('Goal 1.1 C worker ownership', () => {
  const job = {
    videoId: 'video',
    jobId: dispatchId('video', 1),
    attempt: 1,
    storageKey: 'raw.mp4',
    resolutions: ['720p'],
    userId: 'owner',
    slug: 'video',
    title: 'Video',
  };
  function setup() {
    const db = {
      select: jest.fn().mockReturnThis(),
      from: jest.fn().mockReturnThis(),
      limit: jest.fn().mockResolvedValue([{ status: 'processing' }]),
      update: jest.fn().mockReturnThis(),
      set: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      returning: jest.fn().mockResolvedValue([{ id: job.videoId, storageKey: job.storageKey, resolutions: job.resolutions, duration: 10 }]),
    };
    const redis = {
      setnxWithExpiry: jest.fn().mockResolvedValue(true),
      releaseLock: jest.fn(),
      renewLock: jest.fn(),
      isHealthy: jest.fn().mockReturnValue(false),
      get: jest.fn(),
      rpoplpush: jest.fn().mockResolvedValue(JSON.stringify(job)),
      rpush: jest.fn(),
      lrem: jest.fn(),
    };
    const storage = { downloadObjectToFile: jest.fn() };
    const ffmpeg = { terminateActiveProcess: jest.fn() };
    const worker = new TranscoderService(
      db as any,
      redis as any,
      storage as any,
      {} as any,
      ffmpeg as any,
    );
    return { worker, db, redis, storage };
  }
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it.each([
    { jobId: 'old' },
    { attempt: 2 },
    { attempt: 0 },
    { attempt: undefined },
    { attempt: 1.1 },
  ])('refuses invalid identity %j before any lock', async (override) => {
    const { worker, db, redis } = setup();
    await worker.executeTranscoding({ ...job, ...override });
    expect(redis.setnxWithExpiry).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
  });

  it.each(['claim', 'read'])(
    'releases the matching Redis token and cancels heartbeat on %s exception',
    async (step) => {
      const { worker, db, redis } = setup();
      (step === 'claim' ? db.returning : db.limit).mockRejectedValueOnce(
        new Error('db unavailable'),
      );
      await expect(worker.executeTranscoding(job)).rejects.toThrow(
        'db unavailable',
      );
      const [key, token] = redis.setnxWithExpiry.mock.calls[0];
      expect(redis.releaseLock).toHaveBeenCalledWith(key, token);
      expect(db.update).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(60000);
      expect(redis.renewLock).not.toHaveBeenCalled();
      expect(db.update).toHaveBeenCalledTimes(1);
    },
  );

  it('renews the database lease without renewing or releasing an unowned Redis lock', async () => {
    const { worker, db, redis, storage } = setup();
    redis.setnxWithExpiry.mockResolvedValueOnce(false);
    storage.downloadObjectToFile.mockImplementationOnce(async () => {
      await jest.advanceTimersByTimeAsync(30000);
      throw new Error('end simulation');
    });
    await expect(worker.executeTranscoding(job)).rejects.toThrow(
      'end simulation',
    );
    expect(db.set.mock.calls[1][0]).toEqual({
      heartbeat_lease: expect.anything(),
    });
    const guard = new PgDialect().sqlToQuery(db.where.mock.calls.at(-1)[0]);
    expect(guard.params).toContain(db.set.mock.calls[0][0].active_job_id);
    expect(guard.sql).toContain('clock_timestamp()');
    expect(redis.renewLock).not.toHaveBeenCalled();
    expect(redis.releaseLock).not.toHaveBeenCalled();
  });

  it('does not publish a shutdown handoff when release loses ownership', async () => {
    const { worker, db, redis, storage } = setup();
    db.returning
      .mockResolvedValueOnce([{ id: job.videoId, storageKey: job.storageKey, resolutions: job.resolutions, duration: 10 }])
      .mockResolvedValueOnce([]);
    storage.downloadObjectToFile.mockImplementationOnce(async () => {
      await worker.shutdown('SIGTERM');
      throw new Error('interrupted');
    });
    await worker.processNextJob();
    expect(db.set).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'uploaded',
        active_job_id: job.jobId,
        heartbeat_lease: null,
      }),
    );
    expect(redis.rpush).not.toHaveBeenCalled();
    expect(redis.lrem).not.toHaveBeenCalled();
  });
});
