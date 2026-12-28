import {
  claimGuard,
  workerGuard,
  callbackGuard,
  dispatchId,
  leaseExpiry,
} from '../src/modules/transcoder/job-lifecycle';
import { createHmac, randomUUID } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ConfigService } from '@nestjs/config';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import * as schema from '../src/database/schema';
import { VideoService } from '../src/modules/videos/video.service';
import { TranscoderService } from '../src/modules/transcoder/transcoder.service';

const url = process.env.JOB_LIFECYCLE_DATABASE_URL;
const integration = url ? describe : describe.skip;
jest.setTimeout(20000);

integration('Transcode lifecycle on disposable PostgreSQL', () => {
  let pool: Pool;
  let namespace: string;
  let created = false;
  let admin: Pool;
  let video: VideoService;
  let worker: TranscoderService;
  const secret = randomUUID();
  const storage = { completeMultipartUpload: jest.fn() };
  const redis = {
    lrem: jest.fn(),
    rpush: jest.fn().mockResolvedValue(1),
    lrange: jest.fn().mockResolvedValue([]),
    get: jest.fn().mockResolvedValue(null),
    del: jest.fn(),
  };
  const role = process.env.APP_ROLE;

  beforeEach(async () => {
    const endpoint = new URL(url!);
    if (
      !['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname) ||
      endpoint.search
    ) {
      throw new Error(
        'Use a dedicated local PostgreSQL test database without URL options',
      );
    }
    process.env.APP_ROLE = 'api';
    jest.clearAllMocks();
    namespace = 'cycle_' + randomUUID().replaceAll('-', '');
    admin = new Pool({ connectionString: url, connectionTimeoutMillis: 3000 });
    created = false;
    await admin.query('CREATE DATABASE ' + namespace);
    created = true;
    endpoint.pathname = '/' + namespace;
    pool = new Pool({
      connectionString: endpoint.href,
      connectionTimeoutMillis: 3000,
    });
    const db = drizzle(pool, { schema });
    worker = new TranscoderService(
      db,
      redis as any,
      storage as any,
      new ConfigService({ transcoder: { webhookSecret: secret } }),
      {} as any,
    );
    video = new VideoService(db, storage as any, worker);
  });

  afterEach(async () => {
    if (role === undefined) delete process.env.APP_ROLE;
    else process.env.APP_ROLE = role;
    if (!created) return admin?.end();
    try {
      await pool.end();
      await admin.query('DROP DATABASE ' + namespace);
    } finally {
      await admin.end();
    }
  });

  async function migrateThrough(last = 7) {
    const source = join(__dirname, '../drizzle');
    const folder = mkdtempSync(join(tmpdir(), 'cycle-'));
    try {
      const journal = JSON.parse(
        readFileSync(join(source, 'meta/_journal.json'), 'utf8'),
      );
      journal.entries = journal.entries.slice(0, last + 1);
      expect(journal.entries).toHaveLength(last + 1);
      mkdirSync(join(folder, 'meta'));
      writeFileSync(
        join(folder, 'meta/_journal.json'),
        JSON.stringify(journal),
      );
      for (const { tag } of journal.entries) {
        const sql = readFileSync(join(source, tag + '.sql'), 'utf8');
        writeFileSync(join(folder, tag + '.sql'), sql);
      }
      await migrate(drizzle(pool), { migrationsFolder: folder });
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }

  async function seed(
    status: string,
    attempt: number,
    playlist: string | null = null,
  ): Promise<string> {
    const result = await pool.query(
      "INSERT INTO videos(user_id,title,slug,size,estimated_transcoded_size,storage_key,bucket_id,status,attempt,playlist_id) VALUES ('owner','Video',$1,100,90,'raw.mp4','bucket',$2,$3,$4) RETURNING id",
      [randomUUID(), status, attempt, playlist],
    );
    return result.rows[0].id;
  }
  const read = async (id: string) =>
    (await pool.query('SELECT * FROM videos WHERE id=$1', [id])).rows[0];
  const complete = (videoId: string) =>
    video.completeVideo('owner', {
      videoId,
      storageKey: 'raw.mp4',
      duration: 20,
      uploadId: 'multipart',
    });

  it('backfills previous counts and dispatches legacy pending zero as attempt one', async () => {
    await migrateThrough(6);
    const ids: string[] = [];
    for (const n of [0, 1, 2, 3])
      ids.push(await seed(n ? 'failed' : 'uploaded', n));
    await migrateThrough();
    for (const [n, id] of ids.entries())
      expect(await read(id)).toMatchObject({ attempt: n, cycle_attempt: n });
    await pool.query(
      "UPDATE videos SET updated_at=now()-interval '1 minute' WHERE id=$1",
      [ids[0]],
    );
    await expect(worker.recoverStuckJobs()).resolves.toContain(ids[0]);
    expect(await read(ids[0])).toMatchObject({ attempt: 1, cycle_attempt: 1 });
  });

  it.each([-1, 0, 4])(
    'rejects historical failed attempt %i atomically',
    async (n) => {
      await migrateThrough(6);
      const id = await seed('failed', n);
      await expect(migrateThrough()).rejects.toMatchObject({
        cause: { code: '23514', constraint: 'videos_job_cycle_check' },
      });
      const row = await read(id);
      expect(row.attempt).toBe(n);
      expect(row).not.toHaveProperty('cycle_attempt');
      await pool.query('UPDATE videos SET attempt=1 WHERE id=$1', [id]);
      await migrateThrough();
      expect((await read(id)).cycle_attempt).toBe(1);
    },
  );

  it('serializes simultaneous completion before storage and counts once', async () => {
    await migrateThrough();
    const playlist = (
      await pool.query(
        "INSERT INTO playlist(user_id,name) VALUES ('owner','test') RETURNING id",
      )
    ).rows[0].id;
    const id = await seed('uploading', 0, playlist);
    storage.completeMultipartUpload.mockImplementation(async () => delay(150));
    const dispatch = jest.spyOn(worker, 'enqueueTranscodeJob');
    const results = await Promise.all([complete(id), complete(id)]);
    expect(results.map((x) => x.status)).toEqual(['uploaded', 'uploaded']);
    expect(storage.completeMultipartUpload).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledTimes(1);
    await expect(dispatch.mock.results[0].value).resolves.toBe(true);
    expect(redis.rpush).toHaveBeenCalledTimes(1);
    expect(await read(id)).toMatchObject({
      attempt: 1,
      cycle_attempt: 1,
      status: 'uploaded',
    });
    expect(
      (
        await pool.query('SELECT total_videos FROM playlist WHERE id=$1', [
          playlist,
        ])
      ).rows[0].total_videos,
    ).toBe(1);
  });

  it('bounds lock contention without storage or queue effects', async () => {
    await migrateThrough();
    const id = await seed('uploading', 0);
    const lock = await pool.connect();
    try {
      await lock.query('BEGIN');
      await lock.query('SELECT id FROM videos WHERE id=$1 FOR UPDATE', [id]);
      await expect(complete(id)).rejects.toMatchObject({ status: 503 });
      expect(storage.completeMultipartUpload).not.toHaveBeenCalled();
      expect(redis.rpush).not.toHaveBeenCalled();
    } finally {
      await lock.query('ROLLBACK');
      lock.release();
    }
    expect((await read(id)).status).toBe('uploading');
  });

  it('admits one retry, fences stale callbacks and budgets attempts 4 through 6', async () => {
    await migrateThrough(6);
    const id = await seed('failed', 3);
    await migrateThrough();
    const outcomes = await Promise.allSettled([
      video.retryTranscode(id, 'owner'),
      video.retryTranscode(id, 'owner'),
    ]);
    expect(outcomes.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect(outcomes.find((x) => x.status === 'rejected')).toMatchObject({
      reason: { status: 400 },
    });
    expect(redis.rpush).toHaveBeenCalledTimes(1);
    for (const attempt of [4, 5, 6]) {
      expect(await read(id)).toMatchObject({
        status: 'uploaded',
        attempt,
        cycle_attempt: attempt - 3,
        active_job_id: 'vdr_job_' + id + '_' + attempt,
      });
      expect(JSON.parse(redis.rpush.mock.calls[attempt - 4][1])).toMatchObject({
        videoId: id,
        attempt,
        jobId: 'vdr_job_' + id + '_' + attempt,
      });
      await pool.query(
        "UPDATE videos SET status='processing',enqueue_state='processing',heartbeat_lease=now()-interval '1 minute',active_job_id='expired' WHERE id=$1",
        [id],
      );
      for (const status of ['completed', 'failed'] as const) {
        const dto = {
          videoId: id,
          attempt: 1,
          status,
          masterKey: 'videos/' + id + '/master.m3u8',
          totalDuration: 10,
          renditions: ['720p'],
          transcodedSize: 100,
        };
        const body = JSON.stringify(dto);
        const signature =
          'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
        await expect(
          worker.handleWebhook(signature, body, dto),
        ).resolves.toMatchObject({ success: false });
        expect(await read(id)).toMatchObject({
          status: 'processing',
          attempt,
          master_m3u8_key: null,
        });
      }
      await expect(worker.recoverStuckJobs()).resolves.toContain(id);
    }
    expect(await read(id)).toMatchObject({
      status: 'failed',
      attempt: 6,
      cycle_attempt: 3,
    });
    expect(redis.rpush).toHaveBeenCalledTimes(3);
  });
  async function running(attempt = 1) {
    await migrateThrough(6);
    const id = await seed('processing', attempt);
    await migrateThrough();
    await pool.query(
      "UPDATE videos SET enqueue_state='processing',enqueued_at=now(),last_error='old' WHERE id=$1",
      [id],
    );
    return id;
  }

  function signed(
    id: string,
    attempt: number,
    status: 'completed' | 'failed' = 'completed',
    masterKey = 'videos/' + id + '/master.m3u8',
  ) {
    const dto = {
      videoId: id,
      attempt,
      status,
      masterKey,
      totalDuration: 10,
      renditions: ['720p'],
      transcodedSize: 100,
      errorMessage: 'external failure',
    };
    const body = JSON.stringify(dto);
    return worker.handleWebhook(
      'sha256=' + createHmac('sha256', secret).update(body).digest('hex'),
      body,
      dto,
    );
  }

  const cleared = {
    active_job_id: null,
    heartbeat_lease: null,
    enqueued_at: null,
    enqueue_state: 'pending',
  };

  it.each([1, 3])(
    'preserves ownerless external attempt %i despite a leftover processing delivery',
    async (attempt) => {
      const id = await running(attempt);
      const before = await read(id);
      redis.lrange.mockResolvedValue([
        JSON.stringify({
          videoId: id,
          attempt,
          jobId: dispatchId(id, attempt),
        }),
      ]);
      try {
        await expect(worker.recoverStuckJobs()).resolves.toEqual([]);
        expect(await read(id)).toEqual(before);
        expect(redis.rpush).not.toHaveBeenCalled();
        expect(redis.lrem).not.toHaveBeenCalled();
      } finally {
        redis.lrange.mockResolvedValue([]);
      }
      if (attempt === 3) {
        await expect(signed(id, attempt, 'failed')).resolves.toMatchObject({
          message: 'Transcoding failure registered',
        });
        expect(await read(id)).toMatchObject({
          ...cleared,
          status: 'failed',
          attempt,
          last_error: 'external failure',
        });
        await expect(signed(id, attempt)).resolves.toMatchObject({
          success: false,
        });
        return;
      }
      const results = await Promise.all([
        signed(id, attempt),
        signed(id, attempt),
      ]);
      expect(results.map((r) => r.message).sort()).toEqual([
        'Video already ready (idempotent)',
        'Video marked ready',
      ]);
      const ready = await read(id);
      expect(ready).toMatchObject({
        ...cleared,
        status: 'ready',
        last_error: null,
        attempt,
      });
      await expect(signed(id, attempt)).resolves.toMatchObject({
        success: true,
        message: 'Video already ready (idempotent)',
      });
      await expect(signed(id, attempt + 1)).resolves.toMatchObject({
        success: false,
      });
      await expect(
        signed(id, attempt, 'completed', 'other.m3u8'),
      ).resolves.toMatchObject({ success: false });
      await expect(signed(id, 0)).rejects.toMatchObject({ status: 400 });
      expect(await read(id)).toEqual(ready);
    },
  );

  it.each([true, false])(
    'admits only one terminal transition during worker/callback race, live=%s',
    async (live) => {
      const id = await running();
      await pool.query(
        "UPDATE videos SET active_job_id='owner', heartbeat_lease=clock_timestamp()+$2::interval WHERE id=$1",
        [id, live ? '1 minute' : '-1 minute'],
      );
      const before = await read(id);
      expect(
        await worker.markWorkerJobFailed(id, 'wrong owner', 1, 'old'),
      ).toBe(false);
      expect(
        await worker.markWorkerJobFailed(id, 'wrong attempt', 2, 'owner'),
      ).toBe(false);
      expect(await read(id)).toEqual(before);
      const [failed, callback] = await Promise.all([
        worker.markWorkerJobFailed(id, 'failure', 1, 'owner'),
        signed(id, 1),
      ]);
      expect([failed, callback.success]).toEqual([live, !live]);
      const after = await read(id);
      expect(after).toMatchObject({
        ...cleared,
        status: live ? 'failed' : 'ready',
        attempt: 1,
      });
      expect(await worker.markWorkerJobFailed(id, 'again', 1, 'owner')).toBe(
        false,
      );
      expect(await read(id)).toEqual(after);
    },
  );

  it('uses strict worker expiry and inclusive callback expiry at the identical database instant', async () => {
    const id = await running();
    const db = drizzle(pool);
    // Freeze just the database clock in the generated predicates for this boundary check.
    await pool.query(
      "UPDATE videos SET active_job_id='owner',heartbeat_lease='2026-01-01 00:00:00+00' WHERE id=$1",
      [id],
    );
    for (const [guard, expected] of [
      [workerGuard(id, 1, 'owner'), 0],
      [callbackGuard(id, 1), 1],
    ] as const) {
      const query = db
        .select({ id: schema.videos.id })
        .from(schema.videos)
        .where(guard)
        .toSQL();
      expect(query.sql).toContain('clock_timestamp()');
      const result = await pool.query(
        query.sql.replaceAll(
          'clock_timestamp()',
          "timestamptz '2026-01-01 00:00:00+00'",
        ),
        query.params,
      );
      expect(result.rowCount).toBe(expected);
    }
  });

  it('starts the full claim lease after lock acquisition and refuses late renewal', async () => {
    const id = await running();
    const db = drizzle(pool);
    const updated = (guard: ReturnType<typeof claimGuard>) =>
      db
        .update(schema.videos)
        .set({
          status: 'processing',
          enqueue_state: 'processing',
          active_job_id: 'owner',
          heartbeat_lease: leaseExpiry(id),
        })
        .where(guard)
        .returning({ id: schema.videos.id })
        .execute();
    await pool.query(
      "UPDATE videos SET status='uploaded',enqueue_state='enqueued',active_job_id=$2 WHERE id=$1",
      [id, dispatchId(id, 1)],
    );
    const queued = await read(id);
    await expect(updated(claimGuard(id, 2))).resolves.toEqual([]);
    await worker.executeTranscoding({
      videoId: id,
      attempt: 1,
      jobId: 'wrong',
      title: 'video',
      slug: 'video',
      userId: 'owner',
      resolutions: [],
      storageKey: 'raw',
    });
    expect(await read(id)).toEqual(queued);
    const lock = await pool.connect();
    try {
      for (const claim of [true, false]) {
        if (!claim)
          await pool.query(
            "UPDATE videos SET heartbeat_lease=clock_timestamp()+interval '1 second' WHERE id=$1",
            [id],
          );
        const before = await read(id);
        await lock.query('BEGIN');
        await lock.query('SELECT id FROM videos WHERE id=$1 FOR UPDATE', [id]);
        const pending = updated(
          claim ? claimGuard(id, 1) : workerGuard(id, 1, 'owner'),
        );
        let blocked = false;
        for (let i = 0; i < 50 && !blocked; i++) {
          const row = await lock.query(
            'SELECT EXISTS(SELECT FROM pg_stat_activity WHERE pg_backend_pid()=ANY(pg_blocking_pids(pid))) AS blocked',
          );
          blocked = row.rows[0].blocked;
          if (!blocked) await delay(10);
        }
        await delay(claim ? 150 : 1100);
        const release = (
          await lock.query('SELECT clock_timestamp() AS instant')
        ).rows[0].instant;
        await lock.query('COMMIT');
        expect(await pending).toEqual(claim ? [{ id }] : []);
        expect(blocked).toBe(true);
        const current = await read(id);
        if (claim)
          expect(
            current.heartbeat_lease.getTime() - release.getTime(),
          ).toBeGreaterThanOrEqual(60000);
        else expect(current).toEqual(before);
      }
    } finally {
      await lock.query('ROLLBACK');
      lock.release();
    }
  });
});
