import { PlaylistService } from '../src/modules/playlist/playlist.service';
import { CACHE_KEYS } from '../src/common/cache-keys';
import {
  StorageService,
  type ArtifactOrigin,
} from '../src/infra/storage/storage.service';
import { StorageController } from '../src/infra/storage/storage.controller';
import {
  publishedObject,
  artifactFile,
} from '../src/infra/storage/artifact-origin';
import { TranscoderWebhookDto } from '../src/modules/transcoder/dto/transcoder-webhook.dto';
import { DRIZZLE_DB } from '../src/database/database.module';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import {
  claimUpload,
  closeUpload,
  recordMembership,
  reserveUpload,
} from '../src/modules/videos/upload-session.store';
import {
  claimCleanup,
  completeCleanup,
  enqueueCleanup,
  stageGeneration,
  publishGeneration,
  stagePublication,
} from '../src/modules/transcoder/artifact.store';
import {
  ConflictException,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { TranscoderProcessor } from '../src/modules/transcoder/transcoder.processor';
import {
  MAX_ATTEMPT,
  deadlineGuard,
  terminalFields,
  claimGuard,
  workerGuard,
  callbackGuard,
  dispatchId,
  leaseExpiry,
} from '../src/modules/transcoder/job-lifecycle';
import {
  recordDeadLetter,
  resolveDeadLetter,
  recordQuarantine,
} from '../src/modules/transcoder/retry-store';
import { once } from 'node:events';
import { createConnection, createServer, type AddressInfo } from 'node:net';
import { StorageTransferError } from '../src/infra/storage/storage.service';
import { createHash, createHmac, randomUUID } from 'node:crypto';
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
import Redis from 'ioredis';
import { RedisService } from '../src/infra/redis/redis.service';
import {
  TranscoderService,
  QUEUE_KEY,
  PROCESSING_QUEUE_KEY,
} from '../src/modules/transcoder/transcoder.service';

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
  const storage = {
    readArtifact: jest.fn(),
    isR2Enabled: jest.fn(() => true),
    getDefaultBucketId: jest.fn(() => 'bucket'),
    createUpload: jest.fn(async () => randomUUID() as string),
    refreshUpload: jest.fn(
      async ({ key }: { key: string }, uploadId: string) => ({
        key,
        uploadId,
        objectId: key,
        partSize: 5242880,
        parts: [{ partNumber: 1, url: randomUUID() }],
      }),
    ),
    verifyUploadParts: jest.fn(),
    finalizeUpload: jest.fn(),
  };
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

  async function migrateThrough(last = 12) {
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
      storageKey: 'raw/bucket/123-video.mp4',
      duration: 20,
      parts: [{ PartNumber: 1, ETag: 'a'.repeat(32) }],
      uploadId: 'multipart',
    });

  describe('Goal 1.3 D', () => {
    const db = () => drizzle(pool, { schema });
    const playlists = () => new PlaylistService(db());
    const playlist = async () =>
      (
        await pool.query(
          "INSERT INTO playlist(user_id,name) VALUES ('owner','test') RETURNING id",
        )
      ).rows[0].id as string;
    const init = (playlistId?: string, key: string = randomUUID()) =>
      video.initVideo(
        'owner',
        { title: 'Video', slug: key, size: 100, playlistId },
        key,
      );
    const finish = ({
      video: row,
      uploadData,
    }: Awaited<ReturnType<typeof init>>) =>
      video.completeVideo('owner', {
        videoId: row.id,
        storageKey: uploadData.key,
        duration: 20,
        uploadId: uploadData.uploadId,
        parts: [{ PartNumber: 1, ETag: 'b'.repeat(32) }],
      });
    const failure = async (playlistId?: string) => {
      const upload = await init(playlistId);
      const id = upload.video.id;
      await finish(upload);
      await pool.query(
        "UPDATE videos SET status='failed', last_error='invalid media' WHERE id=$1",
        [id],
      );
      await pool.query(
        "INSERT INTO transcode_dead_letters(video_id,attempt,cycle_attempt,origin,reason) VALUES($1,1,1,'worker','invalid_media')",
        [id],
      );
      jest.mocked(worker.enqueueTranscodeJob).mockClear();
      return id;
    };
    const letters = async () =>
      (await pool.query('SELECT * FROM transcode_dead_letters')).rows;
    const targets = async () =>
      (
        await pool.query(
          'SELECT video_id,backend,bucket,object_key FROM cleanup_intents WHERE completed_at IS NULL',
        )
      ).rows;
    const memberships = async () =>
      (
        await pool.query(
          'SELECT video_id,playlist_id FROM playlist_memberships',
        )
      ).rows;
    const total = async () =>
      (await pool.query('SELECT total_videos FROM playlist')).rows[0]
        .total_videos;

    // Observe real waiters in this test's dedicated database before releasing the blocker.
    const waitForLocks = async (count: number, advisory = false) => {
      for (let i = 0; i < 200; i++) {
        const waits = await pool.query(
          "SELECT wait_event FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'",
        );
        if (
          waits.rows.filter((row) => !advisory || row.wait_event === 'advisory')
            .length === count
        )
          return;
        await delay(10);
      }
      throw new Error('Expected ' + count + ' waiting PostgreSQL sessions');
    };
    const contend = async (operations: (() => Promise<unknown>)[]) => {
      const blocker = await pool.connect();
      try {
        await blocker.query('BEGIN');
        await blocker.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
          CACHE_KEYS.storageQuotaLock('owner'),
        ]);
        const outcomes = Promise.allSettled(operations.map((run) => run()));
        try {
          await waitForLocks(operations.length, true);
        } finally {
          await blocker.query('ROLLBACK');
          await outcomes;
        }
        return outcomes;
      } finally {
        blocker.release();
      }
    };

    let savedCap: string | undefined;
    beforeEach(() => {
      savedCap = process.env.MAX_USER_STORAGE_CAP_BYTES;
      process.env.MAX_USER_STORAGE_CAP_BYTES = '340';
      jest.spyOn(worker, 'enqueueTranscodeJob').mockResolvedValue(true);
    });
    afterEach(() => {
      if (savedCap === undefined) delete process.env.MAX_USER_STORAGE_CAP_BYTES;
      else process.env.MAX_USER_STORAGE_CAP_BYTES = savedCap;
      jest.restoreAllMocks();
    });

    it('C07 serializes retry and init at the last 170 bytes of owner capacity', async () => {
      await migrateThrough();
      const id = await failure();
      await init();
      const before = await letters();
      const outcomes = await contend([
        () => video.retryTranscode(id, 'owner'),
        () => init(),
      ]);
      expect(
        outcomes.filter((result) => result.status === 'fulfilled'),
      ).toHaveLength(1);
      expect(outcomes).toContainEqual(
        expect.objectContaining({
          status: 'rejected',
          reason: expect.objectContaining({
            status: 400,
            message: expect.stringMatching(/quota/i),
          }),
        }),
      );
      const active = await pool.query(
        "SELECT sum(size+estimated_transcoded_size) AS bytes FROM videos WHERE status<>'failed'",
      );
      expect(active.rows[0].bytes).toBe('340');
      const retried = outcomes[0].status === 'fulfilled';
      expect((await read(id)).attempt).toBe(retried ? 2 : 1);
      expect(worker.enqueueTranscodeJob).toHaveBeenCalledTimes(retried ? 1 : 0);
      if (retried)
        expect(await letters()).toMatchObject([
          { replacement_attempt: 2, resolved_at: expect.any(Date) },
        ]);
      else expect(await letters()).toEqual(before);
    });

    it('C07 preserves the failure and open letter one byte over quota and accepts exact capacity', async () => {
      await migrateThrough();
      const id = await failure();
      const other = await seed('uploaded', 0);
      await pool.query("UPDATE videos SET user_id='other' WHERE id=$1", [
        other,
      ]);
      const before = await read(id);
      const open = await letters();
      process.env.MAX_USER_STORAGE_CAP_BYTES = '169';
      await expect(video.retryTranscode(id, 'other')).rejects.toMatchObject({
        status: 404,
      });
      await expect(video.retryTranscode(id, 'owner')).rejects.toThrow(/quota/i);
      expect(await read(id)).toEqual(before);
      expect(await letters()).toEqual(open);
      expect(worker.enqueueTranscodeJob).not.toHaveBeenCalled();
      process.env.MAX_USER_STORAGE_CAP_BYTES = '170';
      await video.retryTranscode(id, 'owner');
      expect(await read(id)).toMatchObject({
        status: 'uploaded',
        attempt: 2,
        cycle_attempt: 1,
      });
      expect(await letters()).toMatchObject([
        { replacement_attempt: 2, resolved_at: expect.any(Date) },
      ]);
      expect(worker.enqueueTranscodeJob).toHaveBeenCalledTimes(1);
    });

    it('C08 decrements a counted failed member exactly once under two concurrent deletes', async () => {
      await migrateThrough();
      const pid = await playlist();
      const sibling = await init(pid);
      await finish(sibling);
      const id = await failure(pid);
      const raw = (await read(id)).storage_key;
      await expect(video.deleteVideo('other', id)).rejects.toMatchObject({
        status: 404,
      });
      expect(await total()).toBe(2);
      expect(await targets()).toEqual([]);
      const remove = () => video.deleteVideo('owner', id);
      const outcomes = await contend([remove, remove]);
      expect(outcomes).toContainEqual({
        status: 'fulfilled',
        value: { success: true, id },
      });
      expect(outcomes).toContainEqual({
        status: 'rejected',
        reason: expect.objectContaining({ status: 404 }),
      });
      expect(await total()).toBe(1);
      expect(await memberships()).toEqual([
        { playlist_id: pid, video_id: sibling.video.id },
      ]);
      expect(await read(id)).toBeUndefined();
      expect(await letters()).toEqual([]);
      expect(await targets()).toEqual([
        { video_id: id, backend: 'r2', bucket: 'bucket', object_key: raw },
      ]);
    });

    it('C08/C09 fences late completion while retaining the active upload identity and freeing quota', async () => {
      await migrateThrough();
      const pid = await playlist();
      const sibling = await init(pid);
      await finish(sibling);
      jest.mocked(worker.enqueueTranscodeJob).mockClear();
      const upload = await init(pid, 'in-flight');
      const id = upload.video.id;
      storage.finalizeUpload.mockImplementationOnce(async () => {
        await video.deleteVideo('owner', id);
      });
      await expect(finish(upload)).rejects.toMatchObject({ status: 404 });
      expect(await read(id)).toBeUndefined();
      expect(await total()).toBe(1);
      expect(await memberships()).toEqual([
        { playlist_id: pid, video_id: sibling.video.id },
      ]);
      expect(worker.enqueueTranscodeJob).not.toHaveBeenCalled();
      expect(await targets()).toEqual([
        {
          video_id: id,
          backend: 'r2',
          bucket: 'bucket',
          object_key: upload.uploadData.key,
        },
      ]);
      const session = await pool.query(
        'SELECT * FROM upload_sessions WHERE video_id=$1',
        [id],
      );
      expect(session.rows).toMatchObject([
        {
          provider_upload_id: upload.uploadData.uploadId,
          completion_digest: expect.any(String),
          object_key: upload.uploadData.key,
        },
      ]);
      await expect(init(pid, 'in-flight')).rejects.toMatchObject({
        status: 409,
      });
      await expect(init(pid)).resolves.toBeDefined();
    });

    it('C09 waits for promotion, captures published and staged inventory and fences replay after deletion', async () => {
      await migrateThrough();
      const upload = await init();
      await finish(upload);
      const id = upload.video.id;
      await pool.query(
        "UPDATE videos SET status='processing',enqueue_state='processing' WHERE id=$1",
        [id],
      );
      const origin: ArtifactOrigin = {
        backend: 'local',
        bucket: 'vedora-local',
      };
      const input = { video_id: id, attempt: 1, ...origin };
      const assets = ['master.m3u8', '720p/index.m3u8', '720p/0.ts'].map(
        (relative_path) => ({
          relative_path,
          size: 1n,
          sha256: 'a'.repeat(64),
        }),
      );
      const staged = await db().transaction((tx) =>
        stageGeneration(tx, input, assets),
      );
      const receipt = await db().transaction((tx) =>
        stagePublication(tx, input, assets, {
          totalDuration: 4,
          renditions: ['720p'],
        }),
      );
      let deletion!: Promise<PromiseSettledResult<unknown>[]>;
      await db().transaction(async (tx) => {
        expect(await publishGeneration(tx, receipt, origin)).toBe(true);
        deletion = Promise.allSettled([video.deleteVideo('owner', id)]);
        await waitForLocks(1);
      });
      expect(await deletion).toEqual([
        { status: 'fulfilled', value: { id, success: true } },
      ]);
      const expected = [
        {
          video_id: id,
          backend: 'r2',
          bucket: 'bucket',
          object_key: upload.uploadData.key,
        },
        ...[staged, receipt.generationId].flatMap((generation) =>
          assets.map((asset) => ({
            video_id: id,
            ...origin,
            object_key: ['videos', id, generation, asset.relative_path].join(
              '/',
            ),
          })),
        ),
      ];
      const actual = await targets();
      expect(actual).toHaveLength(expected.length);
      expect(actual).toEqual(expect.arrayContaining(expected));
      expect(
        await db().transaction((tx) => publishGeneration(tx, receipt, origin)),
      ).toBe(false);
      expect(await read(id)).toBeUndefined();
      expect(await targets()).toEqual(expect.arrayContaining(expected));
    });

    it('C08/C09 rolls back deletion evidence, cascades and count on a deferred transaction failure', async () => {
      await migrateThrough();
      const pid = await playlist();
      const id = await failure(pid);
      const snapshot = async () => ({
        video: await read(id),
        memberships: await memberships(),
        letters: await letters(),
        sessions: (await pool.query('SELECT * FROM upload_sessions')).rows,
        total: await total(),
        intents: await targets(),
        reviews: (await pool.query('SELECT * FROM video_deletion_reviews'))
          .rows,
      });
      const before = await snapshot();
      await pool.query(`CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN RAISE EXCEPTION 'forced rollback'; END $$;
         CREATE CONSTRAINT TRIGGER refuse_delete AFTER DELETE ON videos
         DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION refuse()`);
      await expect(video.deleteVideo('owner', id)).rejects.toMatchObject({
        status: 503,
      });
      expect(await snapshot()).toEqual(before);
      await pool.query('DROP TRIGGER refuse_delete ON videos');
      await pool.query('UPDATE playlist SET total_videos=0');
      const drift = await snapshot();
      await expect(video.deleteVideo('owner', id)).rejects.toMatchObject({
        status: 409,
      });
      expect(await snapshot()).toEqual(drift);
      await pool.query('UPDATE playlist SET total_videos=1');

      // A pending claim on another video must survive a conflicting delete.
      const raw = before.video.storage_key;
      const pending = async (ownerId: string) => {
        await pool.query(
          `INSERT INTO cleanup_intents(video_id,backend,bucket,object_key,version,lease_until)
           VALUES($1,'r2','bucket',$2,3,clock_timestamp()+interval '1 minute')`,
          [ownerId, raw],
        );
      };
      const intents = async () =>
        (
          await pool.query(
            'SELECT * FROM cleanup_intents ORDER BY created_at,id',
          )
        ).rows;
      const other = randomUUID();
      await pending(other);
      const collision = await snapshot();
      const claimed = await intents();
      await expect(video.deleteVideo('owner', id)).rejects.toMatchObject({
        status: 409,
        message: 'Storage ownership requires review',
      });
      expect(await snapshot()).toEqual(collision);
      expect(await intents()).toEqual(claimed);

      // Completed history must remain intact. A same-video claim is idempotent.
      await pool.query(
        'UPDATE cleanup_intents SET lease_until=NULL,completed_at=clock_timestamp() WHERE video_id=$1',
        [other],
      );
      await pending(id);
      const history = await intents();
      await expect(video.deleteVideo('owner', id)).resolves.toEqual({
        success: true,
        id,
      });
      expect(await total()).toBe(0);
      expect(await targets()).toHaveLength(1);
      expect(await intents()).toEqual(history);
    });

    it('C08/C09 upgrades 0011 without rewriting legacy totals, reports drift and preserves ambiguous evidence', async () => {
      await migrateThrough(11);
      const pid = await playlist();
      const id = await seed('uploaded', 0, pid);
      await pool.query(
        "UPDATE videos SET master_m3u8_key='legacy/master.m3u8' WHERE id=$1",
        [id],
      );
      await pool.query('UPDATE playlist SET total_videos=5');
      const before = await read(id);
      const original = (await pool.query('SELECT * FROM playlist')).rows;
      await migrateThrough();
      await migrateThrough();
      const report = () => playlists().reportMembershipDrift('owner');
      const expected = [
        {
          playlistId: pid,
          storedTotal: 5,
          countedTotal: 0,
          unverifiedTotal: 1,
          needsReview: true,
        },
      ];
      expect(await playlists().reportMembershipDrift('other')).toEqual([]);
      expect(await report()).toEqual(expected);
      expect(await read(id)).toEqual(before);
      expect((await pool.query('SELECT * FROM playlist')).rows).toEqual(
        original,
      );
      expect(
        (await pool.query('SELECT * FROM video_deletion_reviews')).rows,
      ).toEqual([]);
      await video.deleteVideo('owner', id);
      expect(await report()).toEqual(expected);
      expect(await total()).toBe(5);
      expect(await targets()).toEqual([]);
      expect(
        (await pool.query('SELECT * FROM video_deletion_reviews')).rows,
      ).toMatchObject([
        {
          video_id: id,
          user_id: 'owner',
          playlist_id: pid,
          storage_key: 'raw.mp4',
          bucket_id: 'bucket',
          master_m3u8_key: 'legacy/master.m3u8',
          membership_unverified: true,
          storage_unverified: true,
        },
      ]);
    });

    it('C08 serializes playlist deletion with completion and detaches existing members safely', async () => {
      await migrateThrough();
      const pid = await playlist();
      const sibling = await init(pid);
      await finish(sibling);
      const pending = await init(pid);
      await expect(
        playlists().deletePlaylist('other', pid),
      ).rejects.toMatchObject({ status: 404 });
      expect(await playlists().reportMembershipDrift('owner')).toEqual([
        {
          playlistId: pid,
          storedTotal: 1,
          countedTotal: 1,
          unverifiedTotal: 0,
          needsReview: false,
        },
      ]);
      storage.finalizeUpload.mockImplementationOnce(async () => {
        const outcomes = await contend([
          () => playlists().deletePlaylist('owner', pid),
        ]);
        expect(outcomes).toEqual([
          { status: 'fulfilled', value: { success: true, id: pid } },
        ]);
      });
      await finish(pending);
      expect(await memberships()).toEqual([]);
      expect(await playlists().reportMembershipDrift('owner')).toEqual([]);
      for (const upload of [sibling, pending])
        expect(await read(upload.video.id)).toMatchObject({
          status: 'uploaded',
          playlist_id: null,
        });
      expect(await targets()).toEqual([]);
    });
  });

  describe('Goal 1.3 C', () => {
    const origin: ArtifactOrigin = { backend: 'local', bucket: 'vedora-local' };
    const objects = new Map<string, Buffer>([
      [
        'master.m3u8',
        Buffer.from(
          '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=512000\n720p/index.m3u8\n',
        ),
      ],
      [
        '720p/index.m3u8',
        Buffer.from(
          '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nsegment_000.ts\n#EXT-X-ENDLIST\n',
        ),
      ],
      ['720p/segment_000.ts', Buffer.from([0x47, 1, 2, 3])],
    ]);
    const db = () => drizzle(pool, { schema });
    const stage = (
      id: string,
      source: ArtifactOrigin = origin,
      token?: string,
    ) =>
      db().transaction((tx) =>
        stagePublication(
          tx,
          { video_id: id, attempt: 1, ...source },
          [...objects].map(([relative_path, bytes]) => ({
            relative_path,
            size: BigInt(bytes.length),
            sha256: createHash('sha256').update(bytes).digest('hex'),
          })),
          { totalDuration: 4, renditions: ['720p'] },
          token,
        ),
      );
    const deliver = (dto: TranscoderWebhookDto, receiver = worker) => {
      const body = JSON.stringify(dto);
      return receiver.handleWebhook(
        'sha256=' + createHmac('sha256', secret).update(body).digest('hex'),
        body,
        dto,
      );
    };
    const active = async () => {
      await migrateThrough();
      const id = await seed('uploaded', 0);
      await pool.query(
        "UPDATE videos SET status='processing',attempt=1,cycle_attempt=1,enqueue_state='processing' WHERE id=$1",
        [id],
      );
      return id;
    };
    const claim = (id: string, token: string) =>
      pool.query(
        "UPDATE videos SET active_job_id=$2,heartbeat_lease=clock_timestamp()+interval '1 minute',expected_generation_id=NULL WHERE id=$1",
        [id, token],
      );
    const states = async (id: string) =>
      (
        await pool.query(
          'SELECT state FROM artifact_generations WHERE video_id=$1 ORDER BY state',
          [id],
        )
      ).rows.map((r) => r.state);
    beforeEach(() => {
      storage.readArtifact
        .mockReset()
        .mockImplementation(async (_source: unknown, key: string) =>
          objects.get(key.split('/').slice(3).join('/')),
        );
    });

    it('allows only the exact pre-cutover attempt and video path during the 0011 upgrade', async () => {
      await migrateThrough(10);
      const old = await seed('uploaded', 0);
      await pool.query(
        "UPDATE videos SET status='processing',attempt=1,cycle_attempt=1,enqueue_state='processing' WHERE id=$1",
        [old],
      );
      await migrateThrough();
      expect((await read(old)).legacy_callback_attempt).toBe(1);
      const before = await read(old);
      const wrong = 'videos/' + randomUUID() + '/master.m3u8';
      await expect(signed(old, 1, 'completed', wrong)).resolves.toMatchObject({
        success: false,
      });
      expect(await read(old)).toEqual(before);
      await expect(signed(old, 1, 'failed', wrong)).resolves.toMatchObject({
        success: false,
      });
      expect(await read(old)).toEqual(before);
      await expect(signed(old, 1)).resolves.toMatchObject({ success: true });
      await expect(signed(old, 1)).resolves.toMatchObject({ success: true });
      const fresh = await active();
      expect((await read(fresh)).legacy_callback_attempt).toBeNull();
      await expect(signed(fresh, 1)).resolves.toMatchObject({ success: false });
      await expect(signed(fresh, 1, 'failed')).resolves.toMatchObject({
        success: false,
      });
      expect((await read(fresh)).status).toBe('processing');
    });

    it('replays a signed receipt after the promotion response is lost and rejects conflicting fields', async () => {
      const id = await active();
      const receipt = await stage(id);
      await expect(
        deliver(receipt).then(() => {
          throw Error('reply dropped');
        }),
      ).rejects.toThrow('reply dropped');
      const winner = await read(id);
      expect(winner).toMatchObject({
        status: 'ready',
        master_m3u8_key: receipt.masterKey,
        duration: 4,
        expected_generation_id: receipt.generationId,
      });
      expect(await states(id)).toEqual(['published']);
      await expect(deliver(receipt)).resolves.toMatchObject({
        success: true,
        message: 'Video already ready (idempotent)',
      });
      const conflicts: Partial<TranscoderWebhookDto>[] = [
        { totalDuration: 5 },
        { transcodedSize: receipt.transcodedSize + 1 },
        { renditions: ['360p'] },
        { generationId: randomUUID() },
        { inventorySha256: 'a'.repeat(64) },
        { masterKey: 'videos/' + id + '/master.m3u8' },
        { attempt: 2 },
        { status: 'failed' },
        { errorMessage: 'unexpected' },
      ];
      for (const patch of conflicts)
        await expect(deliver({ ...receipt, ...patch })).resolves.toMatchObject({
          success: false,
        });
      expect(await read(id)).toEqual(winner);
    });

    it('fences a delayed same-attempt write and receipt after the new owner publishes', async () => {
      const id = await active();
      await claim(id, 'old');
      const first = await stage(id, origin, 'old');
      const source = new StorageService(new ConfigService({}), db());
      const dir = mkdtempSync(join(tmpdir(), 'generation-'));
      const cwd = jest.spyOn(process, 'cwd').mockReturnValue(dir);
      try {
        let release!: () => void;
        const delayed = new Promise<void>((r) => {
          release = r;
        }).then(() =>
          source.putArtifact(
            origin,
            first.masterKey,
            Buffer.from('late write'),
          ),
        );
        await claim(id, 'winner');
        const second = await stage(id, origin, 'winner');
        expect(first.generationId).not.toBe(second.generationId);
        for (const [relative, bytes] of [...objects].reverse())
          await source.putArtifact(
            origin,
            second.masterKey.replace('master.m3u8', relative),
            bytes,
          );
        await expect(
          db().transaction((tx) =>
            publishGeneration(tx, second, origin, 'winner'),
          ),
        ).resolves.toBe(true);
        release();
        await delayed;
        expect(await source.readArtifact(origin, second.masterKey)).toEqual(
          objects.get('master.m3u8'),
        );
        expect(await publishedObject(db(), first.masterKey)).toBeUndefined();
        await expect(deliver(first)).resolves.toMatchObject({ success: false });
        await expect(
          db().transaction((tx) => publishGeneration(tx, first, origin, 'old')),
        ).resolves.toBe(false);
        expect((await read(id)).master_m3u8_key).toBe(second.masterKey);
        expect(await states(id)).toEqual(['published', 'staged']);
      } finally {
        cwd.mockRestore();
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('keeps a signed callback from displacing a live worker even when verification started earlier', async () => {
      const id = await active();
      const receipt = await stage(id);
      let resume!: () => void, started!: () => void;
      const pending = new Promise<void>((r) => {
        resume = r;
      });
      const startedRead = new Promise<void>((r) => {
        started = r;
      });
      storage.readArtifact.mockImplementationOnce(
        async (_source: unknown, key: string) => {
          started();
          await pending;
          return objects.get(key.split('/').slice(3).join('/'));
        },
      );
      const callback = deliver(receipt);
      await startedRead;
      await claim(id, 'owner');
      const current = await stage(id, origin, 'owner');
      resume();
      const [response, won] = await Promise.all([
        callback,
        db().transaction((tx) =>
          publishGeneration(tx, current, origin, 'owner'),
        ),
      ]);
      expect(response.success).toBe(false);
      expect(won).toBe(true);
      expect((await read(id)).master_m3u8_key).toBe(current.masterKey);
      expect(await states(id)).toEqual(['published', 'staged']);
    });

    it('fails closed on unavailable or corrupt origin bytes and on a changed inventory', async () => {
      const id = await active(),
        receipt = await stage(id);
      storage.readArtifact.mockRejectedValueOnce(Error('outage'));
      await expect(deliver(receipt)).rejects.toMatchObject({ status: 503 });
      storage.readArtifact.mockResolvedValueOnce(Buffer.from('corrupt'));
      await expect(deliver(receipt)).resolves.toMatchObject({ success: false });
      await pool.query(
        "UPDATE artifact_objects SET size=size+1 WHERE generation_id=$1 AND relative_path='720p/index.m3u8'",
        [receipt.generationId],
      );
      await expect(deliver(receipt)).resolves.toMatchObject({ success: false });
      expect((await read(id)).status).toBe('processing');
      expect(await states(id)).toEqual(['staged']);
    });

    it('blocks both promotion and signed failure after a cleanup intent is committed', async () => {
      const id = await active(),
        receipt = await stage(id);
      await db().transaction((tx) =>
        enqueueCleanup(tx, {
          video_id: id,
          ...origin,
          object_key: receipt.masterKey,
          due_at: new Date(),
        }),
      );
      const before = await read(id);
      await expect(deliver(receipt)).resolves.toMatchObject({ success: false });
      await expect(
        deliver({ ...receipt, status: 'failed' }),
      ).resolves.toMatchObject({ success: false });
      expect(await read(id)).toEqual(before);
      expect(await states(id)).toEqual(['staged']);
      // The callback's first read can see a valid pre-cutover job while
      // cleanup holds its row lock. Verify a fresh intent check after waiting.
      const histories: [boolean, string, boolean][] = [];
      for (const outcome of ['completed', 'failed'] as const) {
        const legacy = await active();
        await pool.query(
          'UPDATE videos SET legacy_callback_attempt=1 WHERE id=$1',
          [legacy],
        );
        const original = await read(legacy);
        let callback!: ReturnType<typeof signed>;
        await db().transaction(async (tx) => {
          await enqueueCleanup(tx, {
            video_id: legacy,
            ...origin,
            object_key: 'videos/' + legacy + '/master.m3u8',
            due_at: new Date(),
          });
          callback = signed(legacy, 1, outcome);
          for (let tries = 0; tries < 200; tries++) {
            const waiting = await pool.query(
              "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND cardinality(pg_blocking_pids(pid))>0",
            );
            if (waiting.rowCount) return;
            await delay(10);
          }
          throw Error('Callback did not wait for cleanup');
        });
        const result = await callback;
        const latest = await read(legacy);
        histories.push([
          result.success,
          latest.status,
          JSON.stringify(original) === JSON.stringify(latest),
        ]);
      }
      expect(histories).toEqual([
        [false, 'processing', true],
        [false, 'processing', true],
      ]);
    });
    it.each(['local', 'r2'])(
      'fetches the verified master, variant and segment from the %s gateway only after publication',
      async (mode) => {
        const id = await active();
        const config = new ConfigService({
          transcoder: { webhookSecret: secret },
          r2:
            mode === 'r2'
              ? {
                  accountId: 'fixture',
                  accessKeyId: 'fixture',
                  secretAccessKey: 'fixture',
                  bucketName: 'public',
                  artifactBucket: 'private',
                  artifactBucketPrivate: true,
                  publicUrl: 'https://example.invalid',
                }
              : {},
        });
        const service = new StorageService(config, db());
        const target = service.artifactOrigin();
        expect(target.backend).toBe(mode);
        const receipt = await stage(id, target);
        const remote = new Map<string, Buffer>();
        if (mode === 'r2') {
          (service as any).s3Client.send = jest.fn(
            async ({
              input,
            }: {
              input: {
                Bucket: string;
                Key: string;
                Body?: Buffer;
                IfNoneMatch?: string;
              };
            }) => {
              expect(input.Bucket).toBe('private');
              if (input.Body) {
                expect(input.IfNoneMatch).toBe('*');
                if (remote.has(input.Key)) throw Error('exists');
                remote.set(input.Key, Buffer.from(input.Body));
                return {};
              }
              const bytes = remote.get(input.Key);
              if (!bytes)
                throw Object.assign(Error('absent'), {
                  $metadata: { httpStatusCode: 404 },
                  name: 'NoSuchKey',
                });
              return { Body: { transformToByteArray: async () => bytes } };
            },
          );
        }
        const source = new TranscoderService(
          db(),
          redis as any,
          service,
          config,
          {} as any,
        );
        const mod = await Test.createTestingModule({
          controllers: [StorageController],
          providers: [
            { provide: DRIZZLE_DB, useValue: db() },
            { provide: StorageService, useValue: service },
          ],
        }).compile();
        const app = mod.createNestApplication();
        app.setGlobalPrefix('api/v1');
        await app.init();
        const dir = mkdtempSync(join(tmpdir(), 'gateway-'));
        const cwd = jest.spyOn(process, 'cwd').mockReturnValue(dir);
        try {
          const http = request(app.getHttpServer());
          const master = new URL(service.getPublicUrl(receipt.masterKey));
          expect(master.pathname).toBe(
            '/api/v1/storage/hls/' + receipt.masterKey,
          );
          const variant = new URL('720p/index.m3u8', master);
          const segment = new URL('segment_000.ts', variant);
          const key = (relative: string) =>
            receipt.masterKey.replace('master.m3u8', relative);
          for (const [relative, bytes] of [...objects].reverse())
            await service.putArtifact(target, key(relative), bytes);
          for (const url of [master, variant, segment])
            await http.get(url.pathname).expect(404);
          await http
            .get('/api/v1/storage/stream')
            .query({ key: receipt.masterKey })
            .expect(404);
          await expect(deliver(receipt, source)).resolves.toMatchObject({
            success: true,
          });
          await expect(
            service.putArtifact(
              target,
              receipt.masterKey,
              Buffer.from('late overwrite'),
            ),
          ).rejects.toThrow();
          for (const [url, relative] of [
            [master, 'master.m3u8'],
            [variant, '720p/index.m3u8'],
            [segment, '720p/segment_000.ts'],
          ] as const) {
            const response = await http
              .get(url.pathname)
              .buffer(true)
              .parse((res, done) => {
                const chunks: Buffer[] = [];
                res.on('data', (chunk: Buffer) =>
                  chunks.push(Buffer.from(chunk)),
                );
                res.on('end', () => done(null, Buffer.concat(chunks)));
              })
              .expect(200);
            expect(response.body).toEqual(objects.get(relative));
          }
          await http
            .get('/api/v1/storage/stream')
            .query({ key: receipt.masterKey.replaceAll('/', '_') })
            .expect(404);
          await http
            .get(new URL('360p/index.m3u8', master).pathname)
            .expect(404);
          const child = key('720p/index.m3u8');
          if (mode === 'local') writeFileSync(artifactFile(child), 'bad');
          else remote.set(child, Buffer.from('bad'));
          await http.get(variant.pathname).expect(503);
          if (mode === 'local') rmSync(artifactFile(child));
          else remote.delete(child);
          await http.get(variant.pathname).expect(404);
        } finally {
          cwd.mockRestore();
          await app.close();
          rmSync(dir, { recursive: true, force: true });
        }
      },
    );
  });

  describe('Goal 1.3 B', () => {
    const metadata = { title: 'Video', slug: 'video', size: 100 };
    const init = () => video.initVideo('owner', metadata, 'stable-key');
    const sessions = async () =>
      (await pool.query('SELECT * FROM upload_sessions')).rows;
    const request = ({
      video,
      uploadData,
    }: Awaited<ReturnType<typeof init>>) => ({
      videoId: video.id,
      storageKey: uploadData.key,
      duration: 20,
      uploadId: uploadData.uploadId,
      parts: [{ PartNumber: 1, ETag: 'b'.repeat(32) }],
    });
    const publish = () =>
      jest.spyOn(worker, 'enqueueTranscodeJob').mockResolvedValue(true);

    beforeEach(async () => {
      await migrateThrough();
    });

    it('commits once before create, refuses concurrent re-creation and refreshes only the pinned target at quota', async () => {
      const cap = process.env.MAX_USER_STORAGE_CAP_BYTES;
      process.env.MAX_USER_STORAGE_CAP_BYTES = '250';
      try {
        let pendingStatus: number | undefined;
        storage.createUpload.mockImplementationOnce(async () => {
          // Another connection must be able to observe the reservation and get the quota lock.
          expect(await sessions()).toHaveLength(1);
          pendingStatus = await init().then(
            () => 200,
            (err) => err.status,
          );
          return 'provider-id';
        });
        const first = await init();
        expect(pendingStatus).toBe(503);
        storage.isR2Enabled.mockReturnValue(false);
        const replay = await init();
        expect(replay.video.id).toBe(first.video.id);
        expect(replay.uploadData.uploadId).toBe('provider-id');
        expect(replay.uploadData.parts).not.toEqual(first.uploadData.parts);
        expect(storage.refreshUpload).toHaveBeenLastCalledWith(
          {
            key: first.uploadData.key,
            bucket: 'bucket',
            size: 100,
            backend: 'r2',
          },
          'provider-id',
        );
        await expect(
          video.initVideo('owner', metadata, 'new-key'),
        ).rejects.toThrow(/quota/i);
        expect(storage.createUpload).toHaveBeenCalledTimes(1);
        expect((await pool.query('SELECT id FROM videos')).rows).toEqual([
          { id: first.video.id },
        ]);
        expect(await sessions()).toEqual([
          expect.objectContaining({
            key_digest: createHash('sha256').update('stable-key').digest('hex'),
            provider_upload_id: 'provider-id',
          }),
        ]);
      } finally {
        storage.isR2Enabled.mockReturnValue(true);
        if (cap === undefined) delete process.env.MAX_USER_STORAGE_CAP_BYTES;
        else process.env.MAX_USER_STORAGE_CAP_BYTES = cap;
      }
    });

    it('distinguishes conflicting metadata, different owners, unkeyed calls and deleted sessions', async () => {
      const first = await init();
      await expect(
        video.initVideo(
          'owner',
          { ...metadata, title: 'changed' },
          'stable-key',
        ),
      ).rejects.toMatchObject({ status: 409 });
      const other = await video.initVideo('other', metadata, 'stable-key');
      const unkeyed = await Promise.all([
        video.initVideo('owner', metadata),
        video.initVideo('owner', metadata),
      ]);
      expect(
        new Set([first, other, ...unkeyed].map((v) => v.uploadData.key)).size,
      ).toBe(4);
      await pool.query('DELETE FROM videos WHERE id=$1', [first.video.id]);
      await expect(init()).rejects.toMatchObject({ status: 409 });
      expect(storage.createUpload).toHaveBeenCalledTimes(4);
      expect(await sessions()).toHaveLength(4);
    });

    it('isolates an uncertain create even after expiry and refuses an invented ID', async () => {
      storage.createUpload.mockRejectedValueOnce(
        new ServiceUnavailableException(),
      );
      await expect(init()).rejects.toMatchObject({ status: 503 });
      await pool.query(
        "UPDATE upload_sessions SET lease_until=now()-interval '1 second'",
      );
      await expect(init()).rejects.toMatchObject({ status: 503 });
      const [session] = await sessions();
      expect(session.provider_upload_id).toBeNull();
      await expect(
        video.completeVideo('owner', {
          videoId: session.video_id,
          storageKey: session.object_key,
          uploadId: 'invented',
          duration: 1,
          parts: [{ PartNumber: 1, ETag: 'a'.repeat(32) }],
        }),
      ).rejects.toMatchObject({ status: 503 });
      expect(storage.createUpload).toHaveBeenCalledTimes(1);
      expect(storage.finalizeUpload).not.toHaveBeenCalled();
      expect((await read(session.video_id)).status).toBe('uploading');
    });

    it('rejects mismatched evidence before and after closure without poisoning the valid completion', async () => {
      const dto = request(await init());
      const dispatch = publish();
      const mismatches = async () => {
        await expect(
          video.completeVideo('owner', { ...dto, storageKey: 'unbound' }),
        ).rejects.toMatchObject({ status: 400 });
        await expect(
          video.completeVideo('owner', { ...dto, uploadId: 'unbound' }),
        ).rejects.toMatchObject({ status: 409 });
        await expect(video.completeVideo('other', dto)).rejects.toMatchObject({
          status: 404,
        });
      };
      await mismatches();
      storage.verifyUploadParts.mockRejectedValueOnce(new ConflictException());
      await expect(
        video.completeVideo('owner', {
          ...dto,
          parts: [{ PartNumber: 1, ETag: 'c'.repeat(32) }],
        }),
      ).rejects.toMatchObject({ status: 409 });
      expect((await sessions())[0].completion_digest).toBeNull();
      expect(storage.finalizeUpload).not.toHaveBeenCalled();
      const completed = await video.completeVideo('owner', dto);
      await mismatches();
      await expect(
        video.completeVideo('owner', { ...dto, duration: 99 }),
      ).rejects.toMatchObject({ status: 409 });
      await expect(video.completeVideo('owner', dto)).resolves.toEqual(
        completed,
      );
      await expect(init()).rejects.toMatchObject({ status: 409 });
      expect(storage.finalizeUpload).toHaveBeenCalledTimes(1);
      expect(dispatch).toHaveBeenCalledTimes(1);
    });

    it('keeps frozen parts after a lost provider reply and accepts only identical reconciliation', async () => {
      const dto = request(await init());
      const dispatch = publish();
      storage.finalizeUpload.mockRejectedValueOnce(new Error('lost reply'));
      await expect(video.completeVideo('owner', dto)).rejects.toMatchObject({
        status: 503,
      });
      expect((await sessions())[0]).toMatchObject({
        completion_digest: expect.stringMatching(/^[a-f0-9]{64}$/),
        closed_at: null,
        lease_until: null,
      });
      await expect(init()).rejects.toMatchObject({ status: 409 });
      await expect(
        video.completeVideo('owner', {
          ...dto,
          parts: [{ PartNumber: 1, ETag: 'c'.repeat(32) }],
        }),
      ).rejects.toMatchObject({ status: 409 });
      expect(dispatch).not.toHaveBeenCalled();
      await expect(video.completeVideo('owner', dto)).resolves.toMatchObject({
        status: 'uploaded',
      });
      expect(storage.verifyUploadParts).toHaveBeenCalledTimes(1);
      expect(storage.finalizeUpload).toHaveBeenCalledTimes(2);
      expect(dispatch).toHaveBeenCalledTimes(1);
    });

    it('rolls back status, membership, count and dispatch together after provider success and retries once', async () => {
      const playlistId = (
        await pool.query(
          "INSERT INTO playlist(user_id,name) VALUES ('owner','test') RETURNING id",
        )
      ).rows[0].id;
      const dto = request(
        await video.initVideo('owner', { ...metadata, playlistId }, 'my-key'),
      );
      const dispatch = publish();
      await pool.query(
        'ALTER TABLE upload_sessions ADD CONSTRAINT simulate_close_failure CHECK (closed_at IS NULL)',
      );
      await expect(video.completeVideo('owner', dto)).rejects.toMatchObject({
        status: 503,
      });
      expect(storage.finalizeUpload).toHaveBeenCalledTimes(1);
      expect(dispatch).not.toHaveBeenCalled();
      expect(await read(dto.videoId)).toMatchObject({
        status: 'uploading',
        attempt: 0,
      });
      const counts = async () =>
        (
          await pool.query(
            'SELECT total_videos,(SELECT count(*)::int FROM playlist_memberships) AS memberships FROM playlist',
          )
        ).rows[0];
      expect(await counts()).toEqual({ total_videos: 0, memberships: 0 });
      await pool.query(
        'ALTER TABLE upload_sessions DROP CONSTRAINT simulate_close_failure',
      );
      await video.completeVideo('owner', dto);
      await video.completeVideo('owner', dto);
      expect(await counts()).toEqual({ total_videos: 1, memberships: 1 });
      expect(await read(dto.videoId)).toMatchObject({
        status: 'uploaded',
        attempt: 1,
        enqueue_state: 'pending',
      });
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(dispatch).toHaveBeenCalledWith(
        expect.objectContaining({ jobId: dispatchId(dto.videoId, 1) }),
      );
      expect(storage.verifyUploadParts).toHaveBeenCalledTimes(1);
    });

    it('fences a stale finalizer even when its provider call succeeds', async () => {
      const dto = request(await init());
      const dispatch = publish();
      storage.finalizeUpload.mockImplementationOnce(async () => {
        await pool.query(
          "UPDATE upload_sessions SET lease_until=now()-interval '1 second'",
        );
      });
      await expect(video.completeVideo('owner', dto)).rejects.toMatchObject({
        status: 503,
      });
      expect(dispatch).not.toHaveBeenCalled();
      expect((await read(dto.videoId)).status).toBe('uploading');
      await video.completeVideo('owner', dto);
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect((await sessions())[0].closed_at).toBeInstanceOf(Date);
    });

    it('binds legacy only after proving a unique mapping and exact provider parts', async () => {
      const dispatch = publish();
      const id = await seed('uploading', 0);
      const conflicting = await seed('uploading', 0);
      await pool.query(
        "UPDATE videos SET storage_key='raw/bucket/123-video.mp4'",
      );
      await expect(complete(id)).rejects.toMatchObject({ status: 409 });
      expect(storage.verifyUploadParts).not.toHaveBeenCalled();
      await pool.query('DELETE FROM videos WHERE id=$1', [conflicting]);
      storage.verifyUploadParts.mockRejectedValueOnce(new ConflictException());
      await expect(complete(id)).rejects.toMatchObject({ status: 409 });
      expect(await sessions()).toEqual([]);
      await complete(id);
      expect((await sessions())[0]).toMatchObject({
        legacy: true,
        provider_upload_id: 'multipart',
      });
      expect(dispatch).toHaveBeenCalledTimes(1);
    });
  });

  describe('Goal 1.3 A', () => {
    const db = () => drizzle(pool, { schema });
    const tables = [
      'upload_sessions',
      'playlist_memberships',
      'artifact_generations',
      'artifact_objects',
      'cleanup_intents',
    ] as const;
    const rows = async (table: (typeof tables)[number]) =>
      (await pool.query('SELECT * FROM ' + table)).rows;
    const expectEmpty = async () => {
      for (const table of tables) expect(await rows(table)).toEqual([]);
    };
    // Each fixture has one claimable row. Hold its lock without changing
    // its version so an UPDATE cannot rely on a concurrent row rewrite.
    async function blockedReclaim(
      table: 'upload_sessions' | 'cleanup_intents',
      claim: (version: number) => Promise<number | null>,
    ) {
      const lock = await pool.connect();
      try {
        await lock.query('BEGIN');
        await lock.query('SELECT 1 FROM ' + table + ' FOR UPDATE');
        const pending = claim(1);
        let blocked = false;
        for (let i = 0; i < 200 && !blocked; i++) {
          const check = await lock.query(
            'SELECT EXISTS(SELECT FROM pg_stat_activity WHERE pg_backend_pid()=ANY(pg_blocking_pids(pid))) AS blocked',
          );
          blocked = check.rows[0].blocked;
          if (!blocked) await delay(10);
        }
        const release = await lock.query('SELECT clock_timestamp()::text AS t');
        await lock.query('COMMIT');
        expect(await pending).toBe(2);
        expect(blocked).toBe(true);
        const lease = await lock.query(
          "SELECT lease_until >= $1::timestamptz + interval '60 seconds' AS full FROM " +
            table,
          [release.rows[0].t],
        );
        expect(lease.rows).toEqual([{ full: true }]);
      } finally {
        await lock.query('ROLLBACK');
        lock.release();
      }
    }

    const session = (video_id: string) => ({
      video_id,
      user_id: 'owner',
      key_digest: 'a'.repeat(64),
      fingerprint: 'b'.repeat(64),
      backend: 'local' as const,
      bucket: 'bucket',
      object_key: 'raw/' + video_id,
      expected_size: 100n,
    });
    const cleanup = (video_id: string) => ({
      video_id,
      backend: 'local' as const,
      bucket: 'bucket',
      object_key: 'raw/' + video_id,
    });
    const generation = (video_id: string) => ({
      video_id,
      attempt: 1,
      backend: 'local' as const,
      bucket: 'bucket',
    });
    const inventory = ['master.m3u8', '720p/index.m3u8', '720p/0.ts'].map(
      (relative_path) => ({
        relative_path,
        sha256: 'c'.repeat(64),
        size: 20n,
      }),
    );
    const playlist = async () =>
      (
        await pool.query(
          "INSERT INTO playlist(user_id,name) VALUES ('owner','Test') RETURNING id",
        )
      ).rows[0].id as string;
    async function activeVideo(playlistId: string | null = null) {
      const id = await seed('uploaded', 0, playlistId);
      await pool.query(
        'UPDATE videos SET attempt=1, cycle_attempt=1 WHERE id=$1',
        [id],
      );
      return id;
    }

    it('installs claim and publication indexes on an empty database', async () => {
      await migrateThrough();
      await expectEmpty();
      const { rows: indexes } = await pool.query(
        "SELECT indexname, indexdef FROM pg_indexes WHERE schemaname='public'",
      );
      const byName = Object.fromEntries(
        indexes.map((i) => [i.indexname, i.indexdef]),
      );
      expect(byName.upload_sessions_owner_key_idx).toMatch(
        /UNIQUE INDEX .*\(user_id, key_digest\) WHERE \(key_digest IS NOT NULL\)/,
      );
      expect(byName.upload_sessions_claim_idx).toContain(
        '(lease_until, video_id) WHERE (closed_at IS NULL)',
      );
      expect(byName.artifact_generations_published_idx).toMatch(
        /UNIQUE INDEX .*\(video_id\) WHERE \(state = 'published'/,
      );
      expect(byName.cleanup_intents_due_idx).toContain(
        '(due_at, id) WHERE (completed_at IS NULL)',
      );
    });

    it('upgrades populated 0008 twice without rewriting history or inferring receipts', async () => {
      await migrateThrough(8);
      await seed('uploading', 0);
      const ready = await activeVideo(await playlist());
      await pool.query(
        "UPDATE videos SET status='ready', master_m3u8_key='legacy/master.m3u8' WHERE id=$1",
        [ready],
      );
      const due = await activeVideo();
      await pool.query(
        "UPDATE videos SET attempt=2, cycle_attempt=2, retry_at=now()+interval '1 minute' WHERE id=$1",
        [due],
      );
      const failed = await activeVideo();
      await pool.query("UPDATE videos SET status='failed' WHERE id=$1", [
        failed,
      ]);
      await db().transaction(async (tx) => {
        await recordDeadLetter(tx, {
          video_id: failed,
          attempt: 1,
          cycle_attempt: 1,
          origin: 'worker',
          reason: 'unknown',
        });
        await recordQuarantine(tx, 'processing', 'synthetic');
      });
      const snapshot = async () =>
        (
          await pool.query(`
            SELECT (SELECT jsonb_agg(v ORDER BY id) FROM videos v) AS videos,
                   (SELECT jsonb_agg(p) FROM playlist p) AS playlists,
                   (SELECT jsonb_agg(d) FROM transcode_dead_letters d) AS letters,
                   (SELECT jsonb_agg(q) FROM transcode_quarantine q) AS quarantine`)
        ).rows;
      const before = await snapshot();
      await migrateThrough();
      await migrateThrough();
      expect(await snapshot()).toEqual(
        before.map((snapshot) => ({
          ...snapshot,
          videos: snapshot.videos.map((row: { id: string }) => ({
            ...row,
            expected_generation_id: null,
            legacy_callback_attempt: row.id === ready ? 1 : null,
          })),
        })),
      );
      await expectEmpty();
      expect(await db().select().from(schema.videos)).toHaveLength(4);
    });

    it('deduplicates concurrent owner requests and isolates conflicting, unkeyed and foreign reservations', async () => {
      await migrateThrough();
      const one = session(await seed('uploading', 0));
      const two = session(await seed('uploading', 0));
      const reserve = (input: Parameters<typeof reserveUpload>[1]) =>
        db().transaction((tx) => reserveUpload(tx, input));
      expect(await reserve({ ...one, user_id: 'other' })).toBe('conflict');
      expect(await reserve({ ...one, expected_size: 101n })).toBe('conflict');
      expect((await Promise.all([reserve(one), reserve(two)])).sort()).toEqual([
        'created',
        'duplicate',
      ]);
      expect(await reserve({ ...two, fingerprint: 'd'.repeat(64) })).toBe(
        'conflict',
      );
      expect(await rows('upload_sessions')).toHaveLength(1);
      const foreign = session(await seed('uploading', 0));
      await pool.query("UPDATE videos SET user_id='other' WHERE id=$1", [
        foreign.video_id,
      ]);
      expect(await reserve({ ...foreign, user_id: 'other' })).toBe('created');
      for (let i = 0; i < 2; i++) {
        const fresh = session(await seed('uploading', 0));
        expect(await reserve({ ...fresh, key_digest: null })).toBe('created');
      }
      expect(await rows('upload_sessions')).toHaveLength(4);
    });

    it('fences expired and competing upload claims and rejects malformed session evidence', async () => {
      await migrateThrough();
      const id = await seed('uploading', 0);
      const claim = (version: number) =>
        db().transaction((tx) => claimUpload(tx, id, version));
      const close = (version: number) =>
        db().transaction((tx) => closeUpload(tx, id, version));
      await db().transaction((tx) => reserveUpload(tx, session(id)));
      for (const invalid of [
        "key_digest='plain-text'",
        "fingerprint='invalid'",
        "backend='unknown'",
        'expected_size=-1',
        'version=-1',
      ]) {
        await expect(
          pool.query('UPDATE upload_sessions SET ' + invalid),
        ).rejects.toMatchObject({ code: '23514' });
      }
      expect((await Promise.all([claim(0), claim(0)])).sort()).toEqual([
        1,
        null,
      ]);
      expect(await claim(1)).toBeNull();
      await pool.query(
        "UPDATE upload_sessions SET lease_until=now()-interval '1 second'",
      );
      expect(await close(1)).toBe(false);
      await blockedReclaim('upload_sessions', claim);
      expect(await close(1)).toBe(false);
      expect(await close(2)).toBe(true);
      expect(await close(2)).toBe(false);
      expect(await claim(2)).toBeNull();
      expect((await rows('upload_sessions'))[0].closed_at).toBeInstanceOf(Date);
    });

    it('allows only one published generation across concurrent same-attempt executions', async () => {
      await migrateThrough();
      const videoId = await activeVideo();
      const stage = () =>
        db().transaction((tx) =>
          stageGeneration(tx, generation(videoId), inventory),
        );
      const ids = await Promise.all([stage(), stage()]);
      expect(new Set(ids).size).toBe(2);
      expect(await rows('artifact_objects')).toHaveLength(6);
      const promotions = await Promise.allSettled(
        ids.map((id) =>
          pool.query(
            "UPDATE artifact_generations SET state='published' WHERE id=$1",
            [id],
          ),
        ),
      );
      expect(promotions.filter((r) => r.status === 'fulfilled')).toHaveLength(
        1,
      );
      expect(promotions).toContainEqual(
        expect.objectContaining({
          status: 'rejected',
          reason: expect.objectContaining({
            code: '23505',
            constraint: 'artifact_generations_published_idx',
          }),
        }),
      );
      expect(
        (await rows('artifact_generations')).map((g) => g.state).sort(),
      ).toEqual(['published', 'staged']);
      await expect(
        pool.query('DELETE FROM artifact_generations WHERE id=$1', [ids[0]]),
      ).rejects.toMatchObject({ code: '23503' });
    });

    it('rejects stale attempts and invalid inventories without leaving partial evidence', async () => {
      await migrateThrough();
      const id = await activeVideo();
      const stage = (attempt: number, items: typeof inventory) =>
        db().transaction((tx) =>
          stageGeneration(tx, { ...generation(id), attempt }, items),
        );
      await expect(stage(2, inventory)).rejects.toThrow();
      await expect(stage(1, inventory.slice(1))).rejects.toThrow();
      // A duplicate in a second batch must roll back the first 1,000 objects.
      const batch = Array.from({ length: 999 }, (_, n) => ({
        ...inventory[2],
        relative_path: '720p/' + n + '.ts',
      }));
      await expect(
        stage(1, [inventory[0], ...batch, inventory[0]]),
      ).rejects.toMatchObject({ cause: { code: '23505' } });
      for (const invalid of [
        { relative_path: '../outside' },
        { size: 0n },
        { sha256: 'invalid' },
      ]) {
        await expect(
          stage(1, [inventory[0], { ...inventory[1], ...invalid }]),
        ).rejects.toThrow();
      }
      await expectEmpty();
      await expect(
        db().transaction(async (tx) => {
          await stageGeneration(tx, generation(id), inventory);
          await enqueueCleanup(tx, cleanup(id));
          throw new Error('rollback evidence');
        }),
      ).rejects.toThrow('rollback evidence');
      await expectEmpty();
    });

    it('keeps durable evidence after video deletion while membership follows the video', async () => {
      await migrateThrough();
      const list = await playlist();
      const id = await seed('uploading', 0, list);
      await db().transaction((tx) => reserveUpload(tx, session(id)));
      await pool.query(
        "UPDATE videos SET status='uploaded', attempt=1, cycle_attempt=1 WHERE id=$1",
        [id],
      );
      const count = (playlistId: string) =>
        db().transaction((tx) => recordMembership(tx, id, playlistId));
      expect(await count(await playlist())).toBe(false);
      expect((await Promise.all([count(list), count(list)])).sort()).toEqual([
        false,
        true,
      ]);
      expect(await rows('playlist_memberships')).toEqual([
        expect.objectContaining({ video_id: id, playlist_id: list }),
      ]);
      const staged = await db().transaction((tx) =>
        stageGeneration(tx, generation(id), inventory),
      );
      await db().transaction((tx) => enqueueCleanup(tx, cleanup(id)));
      await pool.query('DELETE FROM videos WHERE id=$1', [id]);
      expect(await rows('playlist_memberships')).toEqual([]);
      expect(await rows('upload_sessions')).toEqual([
        expect.objectContaining({
          video_id: id,
          key_digest: session(id).key_digest,
        }),
      ]);
      expect(await rows('artifact_generations')).toEqual([
        expect.objectContaining({ video_id: id, id: staged }),
      ]);
      expect(await rows('artifact_objects')).toHaveLength(3);
      expect(await rows('cleanup_intents')).toEqual([
        expect.objectContaining(cleanup(id)),
      ]);
    });

    it('deduplicates cleanup, respects the due time and fences superseded cleanup claims', async () => {
      await migrateThrough();
      const source = cleanup(await activeVideo());
      const enqueue = () =>
        db().transaction((tx) => enqueueCleanup(tx, source));
      expect((await Promise.all([enqueue(), enqueue()])).sort()).toEqual([
        false,
        true,
      ]);
      const [{ id }] = await rows('cleanup_intents');
      const claim = (version: number) =>
        db().transaction((tx) => claimCleanup(tx, id, version));
      const finish = (version: number) =>
        db().transaction((tx) => completeCleanup(tx, id, version));
      await pool.query(
        "UPDATE cleanup_intents SET due_at=now()+interval '1 hour'",
      );
      expect(await claim(0)).toBeNull();
      await pool.query(
        "UPDATE cleanup_intents SET due_at=now()-interval '1 hour'",
      );
      expect((await Promise.all([claim(0), claim(0)])).sort()).toEqual([
        1,
        null,
      ]);
      expect(await claim(1)).toBeNull();
      await pool.query(
        "UPDATE cleanup_intents SET lease_until=now()-interval '1 second'",
      );
      expect(await finish(1)).toBe(false);
      await blockedReclaim('cleanup_intents', claim);
      expect(await finish(1)).toBe(false);
      expect(await finish(2)).toBe(true);
      expect(await finish(2)).toBe(false);
      expect(await claim(2)).toBeNull();
      expect(await enqueue()).toBe(true);
      expect(await rows('cleanup_intents')).toHaveLength(2);
    });
  });

  describe('0008 retry storage', () => {
    const letters = async () =>
      (
        await pool.query(
          'SELECT * FROM transcode_dead_letters ORDER BY attempt',
        )
      ).rows;
    const evidence = (id: string) => ({
      video_id: id,
      attempt: 4,
      cycle_attempt: 1,
      origin: 'worker' as const,
      reason: 'invalid_media' as const,
    });

    it('upgrades populated 0007 without rewriting any video field or inventing evidence', async () => {
      await migrateThrough(7);
      for (const [status, attempt] of [
        ['uploading', 0],
        ['uploaded', 0],
        ['processing', 5],
        ['failed', 6],
        ['ready', 1],
      ] as const) {
        const id = await seed('uploaded', 0);
        await pool.query(
          `UPDATE videos SET status=$2, attempt=$3, cycle_attempt=$4,
           enqueue_state=CASE WHEN $2='processing' THEN 'processing' ELSE 'pending' END,
           active_job_id=CASE WHEN $2='processing' THEN 'owner' END,
           heartbeat_lease=CASE WHEN $2='processing' THEN now()+interval '1 minute' END,
           last_error=CASE WHEN $2='failed' THEN 'prior failure' END WHERE id=$1`,
          [id, status, attempt, attempt > 3 ? attempt - 3 : attempt],
        );
      }
      const snapshot = async () =>
        (
          await pool.query(
            'SELECT to_jsonb(v) AS data FROM videos v ORDER BY id',
          )
        ).rows.map((r) => r.data);
      const before = await snapshot();
      await migrateThrough(8);
      await migrateThrough(8);
      expect(await snapshot()).toEqual(
        before.map((row) => ({ ...row, retry_at: null })),
      );
      expect(await letters()).toEqual([]);
      expect(
        (await pool.query('SELECT * FROM transcode_quarantine')).rows,
      ).toEqual([]);
      const db = drizzle(pool, { schema });
      const failed = before.find((row) => row.status === 'failed');
      await expect(
        db.transaction((tx) =>
          resolveDeadLetter(tx, failed.id, failed.attempt),
        ),
      ).resolves.toBe(false);
    });

    it('installs indexed deadlines and retention paths on an empty database', async () => {
      await migrateThrough();
      const indexes = (
        await pool.query(
          "SELECT indexname, indexdef FROM pg_indexes WHERE schemaname='public'",
        )
      ).rows;
      const byName = Object.fromEntries(
        indexes.map((i) => [i.indexname, i.indexdef]),
      );
      expect(byName.videos_retry_due_idx).toContain(
        '(retry_at, id) WHERE (retry_at IS NOT NULL)',
      );
      expect(byName.transcode_dead_letters_open_idx).toContain(
        '(created_at, video_id, attempt) WHERE (resolved_at IS NULL)',
      );
      expect(byName.transcode_dead_letters_retention_idx).toContain(
        '(resolved_at, video_id, attempt) WHERE (resolved_at IS NOT NULL)',
      );
      expect(byName.transcode_quarantine_retention_idx).toContain(
        '(created_at, digest, source, reason)',
      );
      const id = await seed('uploaded', 0);
      await pool.query(
        'UPDATE videos SET attempt=5, cycle_attempt=2, retry_at=now() WHERE id=$1',
        [id],
      );
      const scheduled = await read(id);
      expect(scheduled.retry_at).toBeInstanceOf(Date);
      for (const assignment of [
        "status='failed'",
        "enqueue_state='enqueued'",
        "active_job_id='other'",
        'heartbeat_lease=now()',
        'enqueued_at=now()',
        'cycle_attempt=1',
        "retry_at='infinity'",
      ]) {
        await expect(
          pool.query('UPDATE videos SET ' + assignment + ' WHERE id=$1', [id]),
        ).rejects.toMatchObject({
          code: '23514',
          constraint: 'videos_retry_at_check',
        });
      }
      expect(await read(id)).toEqual(scheduled);
    });

    it('allows one writer and one resolution per execution and cascades the history on deletion', async () => {
      await migrateThrough();
      const db = drizzle(pool, { schema });
      const id = await seed('uploaded', 0);
      await pool.query(
        "UPDATE videos SET status='failed', attempt=4, cycle_attempt=1 WHERE id=$1",
        [id],
      );
      const write = () =>
        db.transaction((tx) => recordDeadLetter(tx, evidence(id)));
      const writers = await Promise.allSettled([write(), write()]);
      expect(writers.filter((w) => w.status === 'fulfilled')).toHaveLength(1);
      expect(writers).toContainEqual(
        expect.objectContaining({
          status: 'rejected',
          reason: expect.objectContaining({
            cause: expect.objectContaining({ code: '23505' }),
          }),
        }),
      );
      expect(await letters()).toEqual([
        {
          ...evidence(id),
          created_at: expect.any(Date),
          resolved_at: null,
          replacement_attempt: null,
        },
      ]);
      const resolve = () =>
        db.transaction((tx) => resolveDeadLetter(tx, id, 4));
      expect((await Promise.all([resolve(), resolve()])).sort()).toEqual([
        false,
        true,
      ]);
      const [resolved] = await letters();
      expect(resolved).toMatchObject({
        resolved_at: expect.any(Date),
        replacement_attempt: 5,
      });
      await db.transaction((tx) =>
        recordDeadLetter(tx, { ...evidence(id), attempt: 5 }),
      );
      expect(await letters()).toEqual([
        resolved,
        expect.objectContaining({ attempt: 5, resolved_at: null }),
      ]);
      await pool.query('DELETE FROM videos WHERE id=$1', [id]);
      expect(await letters()).toEqual([]);
      await expect(write()).rejects.toMatchObject({ cause: { code: '23503' } });
    });

    it('rejects invalid evidence and prevents resolving an exhausted identity', async () => {
      await migrateThrough();
      const db = drizzle(pool, { schema });
      const id = await seed('uploaded', 0);
      await db.transaction((tx) =>
        recordDeadLetter(tx, { ...evidence(id), attempt: 2147483647 }),
      );
      await expect(
        db.transaction((tx) => resolveDeadLetter(tx, id, 2147483647)),
      ).resolves.toBe(false);
      for (const assignment of [
        "origin='bad'",
        "reason='raw diagnostic'",
        "reason='publication'",
        'cycle_attempt=4',
        'attempt=0',
        'resolved_at=now()',
        'replacement_attempt=4',
        'resolved_at=now(), replacement_attempt=1',
      ]) {
        await expect(
          pool.query('UPDATE transcode_dead_letters SET ' + assignment),
        ).rejects.toMatchObject({ code: '23514' });
      }
      expect(await letters()).toEqual([
        expect.objectContaining({
          attempt: 2147483647,
          resolved_at: null,
          replacement_attempt: null,
        }),
      ]);
    });

    it('rolls back a guarded failure when its evidence insert fails', async () => {
      await migrateThrough();
      const db = drizzle(pool, { schema });
      const id = await seed('uploaded', 0);
      await pool.query(
        "UPDATE videos SET status='processing', enqueue_state='processing', attempt=4, cycle_attempt=1, active_job_id='owner', heartbeat_lease=now()+interval '1 minute' WHERE id=$1",
        [id],
      );
      const before = await read(id);
      await expect(
        db.transaction(async (tx) => {
          const changed = await tx
            .update(schema.videos)
            .set(terminalFields('failed', 'Invalid media'))
            .where(workerGuard(id, 4, 'owner'))
            .returning({ id: schema.videos.id });
          expect(changed).toEqual([{ id }]);
          await recordDeadLetter(tx, evidence(id));
          await recordDeadLetter(tx, evidence(id));
        }),
      ).rejects.toMatchObject({ cause: { code: '23505' } });
      expect(await read(id)).toEqual(before);
      expect(await letters()).toEqual([]);
    });

    it('stores only a digest and fixed quarantine metadata, preserving the first retention clock', async () => {
      await migrateThrough();
      const db = drizzle(pool, { schema });
      const raw = 'malformed-' + randomUUID();
      const record = (source: 'queue' | 'processing') =>
        db.transaction((tx) => recordQuarantine(tx, source, raw));
      expect(
        (await Promise.all([record('queue'), record('queue')])).sort(),
      ).toEqual([false, true]);
      const entries = async () =>
        (await pool.query('SELECT * FROM transcode_quarantine ORDER BY source'))
          .rows;
      const original = await entries();
      expect(original).toEqual([
        {
          digest: createHash('sha256').update(raw).digest('hex'),
          source: 'queue',
          reason: 'malformed',
          created_at: expect.any(Date),
        },
      ]);
      await expect(record('queue')).resolves.toBe(false);
      expect(await entries()).toEqual(original);
      await expect(record('processing')).resolves.toBe(true);
      expect(await entries()).toHaveLength(2);
      for (const assignment of [
        "digest='raw'",
        "reason='raw'",
        "source='raw'",
      ]) {
        await expect(
          pool.query(
            'UPDATE transcode_quarantine SET ' +
              assignment +
              " WHERE source='queue'",
          ),
        ).rejects.toMatchObject({ code: '23514' });
      }
    });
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
    await pool.query(
      "UPDATE videos SET storage_key='raw/bucket/123-video.mp4'",
    );
    let concurrentStatus: number | undefined;
    storage.finalizeUpload.mockImplementationOnce(async () => {
      concurrentStatus = await complete(id).then(
        () => 200,
        (err) => err.status,
      );
    });
    const dispatch = jest.spyOn(worker, 'enqueueTranscodeJob');
    const winner = await complete(id);
    expect(concurrentStatus).toBe(503);
    const results = [winner, await complete(id)];
    expect(results.map((x) => x.status)).toEqual(['uploaded', 'uploaded']);
    expect(storage.finalizeUpload).toHaveBeenCalledTimes(1);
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
      expect(storage.finalizeUpload).not.toHaveBeenCalled();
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
          storageKey: 'raw.mp4',
          resolutions: ['720p'],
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
  const live = process.env.JOB_LIFECYCLE_REDIS_URL ? describe : describe.skip;
  live('handoff recovery with disposable Redis', () => {
    let client: Redis;
    let adapter: RedisService;
    let db: ReturnType<typeof createDb>;
    const createDb = () => drizzle(pool, { schema });
    const makeWorker = (source = {}, ffmpeg = {}) =>
      new TranscoderService(
        db,
        adapter,
        source as any,
        new ConfigService(),
        ffmpeg as any,
      );
    const payload = (id: string, attempt = 1) => ({
      videoId: id,
      attempt,
      jobId: dispatchId(id, attempt),
      userId: 'owner',
      storageKey: 'raw.mp4',
      resolutions: ['720p'],
      title: 'Video',
      slug: 'video',
    });
    const queued = async () =>
      (await client.lrange(QUEUE_KEY, 0, -1)).map((raw) => JSON.parse(raw));
    const age = (id: string) =>
      pool.query(
        "UPDATE videos SET enqueued_at = now()-interval '20 minutes' WHERE id=$1",
        [id],
      );
    async function reserve(attempt = 1) {
      const id = await seed('uploaded', 0);
      await pool.query(
        "UPDATE videos SET attempt=$2,cycle_attempt=$2,enqueue_state='enqueued',active_job_id=$3,enqueued_at=now(),resolutions=$4 WHERE id=$1",
        [id, attempt, dispatchId(id, attempt), JSON.stringify(['720p'])],
      );
      return id;
    }
    const processing = (id: string, liveLease: boolean) =>
      pool.query(
        "UPDATE videos SET status='processing',enqueue_state='processing',active_job_id='owner',heartbeat_lease=now()+$2*interval '1 minute' WHERE id=$1",
        [id, liveLease ? 1 : -1],
      );
    beforeEach(async () => {
      const address = new URL(process.env.JOB_LIFECYCLE_REDIS_URL!);
      if (
        address.protocol !== 'redis:' ||
        !['localhost', '127.0.0.1', '[::1]'].includes(address.hostname) ||
        address.search
      ) {
        throw new Error(
          'Use a dedicated loopback Redis instance without query options',
        );
      }
      await migrateThrough();
      client = new Redis(address.href, {
        keyPrefix: namespace + ':',
        lazyConnect: true,
        retryStrategy: () => null,
      });
      await client.connect();
      adapter = new RedisService(new ConfigService());
      Object.assign(adapter, { client, isConnected: true });
      db = createDb();
    });
    afterEach(async () => {
      try {
        if (client?.status === 'ready')
          await client.del(QUEUE_KEY, PROCESSING_QUEUE_KEY);
      } finally {
        client?.disconnect();
      }
    });

    describe('Goal 1.2 E', () => {
      const original = process.env;
      beforeEach(() => {
        process.env = { ...original, TRANSCODE_RETRY_ENABLED: 'true' };
      });
      afterEach(() => {
        process.env = original;
        jest.restoreAllMocks();
      });

      const lettersFor = async (id: string) =>
        (
          await pool.query(
            'SELECT * FROM transcode_dead_letters WHERE video_id=$1',
            [id],
          )
        ).rows;
      const copies = () => client.lrange(PROCESSING_QUEUE_KEY, 0, -1);
      const delivery = (id: string, attempt: number) =>
        expect.objectContaining({
          videoId: id,
          attempt,
          jobId: dispatchId(id, attempt),
        });
      const agePending = (id: string) =>
        pool.query(
          "UPDATE videos SET updated_at=now()-interval '1 minute' WHERE id=$1",
          [id],
        );

      async function due() {
        const id = await reserve(2);
        await pool.query(
          "UPDATE videos SET enqueue_state='pending', active_job_id=null, enqueued_at=null, retry_at=now()-interval '1 minute' WHERE id=$1",
          [id],
        );
        return id;
      }

      async function failThirdAttempt() {
        const id = await reserve(3);
        await processing(id, true);
        expect(
          await makeWorker().markWorkerJobFailed(
            id,
            new Error('unknown'),
            3,
            'owner',
          ),
        ).toBe(true);
        return id;
      }

      async function expectReplacement(
        id: string,
        attempt: number,
        cycle: number,
      ) {
        expect(await read(id)).toMatchObject({
          status: 'uploaded',
          enqueue_state: 'enqueued',
          attempt,
          cycle_attempt: cycle,
          active_job_id: dispatchId(id, attempt),
          heartbeat_lease: null,
          retry_at: null,
        });
        expect(await queued()).toEqual([delivery(id, attempt)]);
        expect(await copies()).toEqual([]);
      }

      it('admits one of two competing schedulers for 20 rounds', async () => {
        for (let round = 0; round < 20; round++) {
          const id = await due();
          const winners = await Promise.all([
            makeWorker().dispatchDueRetries(),
            makeWorker().dispatchDueRetries(),
          ]);
          expect(winners.flat()).toEqual([id]);
          await expectReplacement(id, 2, 2);
          expect(await lettersFor(id)).toEqual([]);
          await client.del(QUEUE_KEY);
        }
      }, 60000);

      it('resolves exactly one terminal record in owner retry races for 20 rounds', async () => {
        const retry = () => new VideoService(db, storage as any, makeWorker());
        for (let round = 0; round < 20; round++) {
          const id = await failThirdAttempt();
          const attempts = await Promise.allSettled([
            retry().retryTranscode(id, 'owner'),
            retry().retryTranscode(id, 'owner'),
            retry().retryTranscode(id, 'other'),
          ]);
          expect(attempts.filter((r) => r.status === 'fulfilled')).toHaveLength(
            1,
          );
          expect(attempts.filter((r) => r.status === 'rejected')).toMatchObject(
            [{ reason: { status: 400 } }, { reason: { status: 404 } }],
          );
          await expectReplacement(id, 4, 1);
          expect(await lettersFor(id)).toEqual([
            expect.objectContaining({
              attempt: 3,
              resolved_at: expect.any(Date),
              replacement_attempt: 4,
            }),
          ]);
          await client.del(QUEUE_KEY);
        }
      }, 60000);

      it('fences the worker versus signed callback for 20 rounds across both lease states', async () => {
        for (let round = 0; round < 20; round++) {
          const id = await reserve(3);
          const live = round % 2 === 0;
          await processing(id, live);
          await pool.query(
            'UPDATE videos SET legacy_callback_attempt=attempt WHERE id=$1',
            [id],
          );
          const [marked, callback] = await Promise.all([
            makeWorker().markWorkerJobFailed(
              id,
              new Error('unknown'),
              3,
              'owner',
            ),
            signed(id, 3, 'failed'),
          ]);
          expect(marked).toBe(live);
          expect(callback.message).toBe(
            live
              ? 'Fenced out: failure not registered'
              : 'Transcoding failure registered',
          );
          expect(await read(id)).toMatchObject({
            ...cleared,
            status: 'failed',
            attempt: 3,
            cycle_attempt: 3,
            retry_at: null,
          });
          expect(await lettersFor(id)).toEqual([
            expect.objectContaining({
              attempt: 3,
              origin: live ? 'worker' : 'callback',
              resolved_at: null,
            }),
          ]);
          expect(await queued()).toEqual([]);
          expect(await copies()).toEqual([]);
        }
      }, 60000);

      it('recovers expired leases once without displacing renewing owners for 20 rounds', async () => {
        for (let round = 0; round < 20; round++) {
          const expired = await reserve(3);
          const active = await reserve();
          await processing(expired, false);
          await processing(active, true);
          const [a, b, renewed] = await Promise.all([
            makeWorker().recoverStuckJobs(),
            makeWorker().recoverStuckJobs(),
            db
              .update(schema.videos)
              .set({ heartbeat_lease: leaseExpiry(active) })
              .where(workerGuard(active, 1, 'owner'))
              .returning({ id: schema.videos.id }),
          ]);
          expect([...a, ...b]).toEqual([expired]);
          expect(renewed).toEqual([{ id: active }]);
          expect(await read(active)).toMatchObject({
            status: 'processing',
            active_job_id: 'owner',
            attempt: 1,
            cycle_attempt: 1,
          });
          expect(await lettersFor(active)).toEqual([]);
          expect(await read(expired)).toMatchObject({
            ...cleared,
            status: 'failed',
            attempt: 3,
            cycle_attempt: 3,
          });
          expect(await lettersFor(expired)).toEqual([
            expect.objectContaining({
              attempt: 3,
              origin: 'sweeper',
              reason: 'lease_expired',
              resolved_at: null,
            }),
          ]);
          expect(await queued()).toEqual([]);
          expect(await copies()).toEqual([]);
        }
      }, 60000);

      // Faults below are injected at persistence or transport boundaries.
      // Recreating a service does not simulate a full process restart.
      const terminalWorker = (
        download = jest
          .fn()
          .mockRejectedValue(new StorageTransferError('source_missing')),
      ) =>
        makeWorker(
          { downloadObjectToFile: download },
          { terminateActiveProcess: jest.fn() },
        );

      it('rolls back before commit and recovers the processing copy after database repair', async () => {
        const id = await reserve(3);
        const raw = JSON.stringify(payload(id, 3));
        await client.rpush(QUEUE_KEY, raw);
        await pool.query(`
              CREATE FUNCTION reject_letter() RETURNS trigger LANGUAGE plpgsql AS $$
                BEGIN RAISE EXCEPTION 'injected commit failure'; END $$;
              CREATE CONSTRAINT TRIGGER reject_at_commit AFTER INSERT ON transcode_dead_letters
              DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION reject_letter();
            `);
        await terminalWorker().processNextJob();
        expect(await copies()).toEqual([raw]);
        expect(await queued()).toEqual([]);
        expect(await lettersFor(id)).toEqual([]);
        expect(await read(id)).toMatchObject({
          status: 'processing',
          attempt: 3,
          cycle_attempt: 3,
        });
        await pool.query(
          'DROP TRIGGER reject_at_commit ON transcode_dead_letters',
        );
        await pool.query(
          "UPDATE videos SET heartbeat_lease=now()-interval '1 minute' WHERE id=$1",
          [id],
        );
        expect(await makeWorker().recoverStuckJobs()).toEqual([id]);
        expect(await read(id)).toMatchObject({
          ...cleared,
          status: 'failed',
          attempt: 3,
          cycle_attempt: 3,
        });
        expect(await lettersFor(id)).toEqual([
          expect.objectContaining({
            attempt: 3,
            origin: 'sweeper',
            reason: 'lease_expired',
          }),
        ]);
        expect(await copies()).toEqual([]);
        expect(await queued()).toEqual([]);
      });

      it('repairs a committed owner retry interrupted after commit before publication', async () => {
        const id = await failThirdAttempt();
        const service = makeWorker();
        jest
          .spyOn(service, 'enqueueTranscodeJob')
          .mockRejectedValueOnce(new Error('interrupted'));
        const owner = new VideoService(db, storage as any, service);
        await expect(owner.retryTranscode(id, 'owner')).rejects.toThrow(
          'interrupted',
        );
        expect(await read(id)).toMatchObject({
          ...cleared,
          status: 'uploaded',
          attempt: 4,
          cycle_attempt: 1,
          retry_at: null,
        });
        const resolved = await lettersFor(id);
        expect(resolved).toEqual([
          expect.objectContaining({
            attempt: 3,
            resolved_at: expect.any(Date),
            replacement_attempt: 4,
          }),
        ]);
        expect(await queued()).toEqual([]);
        await agePending(id);
        expect(await makeWorker().recoverStuckJobs()).toEqual([id]);
        await expectReplacement(id, 4, 1);
        expect(await lettersFor(id)).toEqual(resolved);
      });

      it('executes one attempt after push response loss and duplicate publication', async () => {
        const id = await due();
        jest
          .spyOn(adapter, 'rpush')
          .mockImplementationOnce(async (key, raw) => {
            await client.rpush(key, raw);
            throw new Error('response lost after push');
          });
        expect(await makeWorker().dispatchDueRetries()).toEqual([]);
        expect(await queued()).toEqual([delivery(id, 2)]);
        expect(await read(id)).toMatchObject({
          enqueue_state: 'pending',
          attempt: 2,
          cycle_attempt: 2,
          retry_at: null,
        });
        await agePending(id);
        expect(await makeWorker().recoverStuckJobs()).toEqual([id]);
        expect(await queued()).toEqual([delivery(id, 2), delivery(id, 2)]);
        const download = jest
          .fn()
          .mockRejectedValue(new StorageTransferError('source_missing'));
        await terminalWorker(download).processNextJob();
        await terminalWorker(download).processNextJob();
        await makeWorker().recoverStuckJobs();
        expect(download).toHaveBeenCalledTimes(1);
        expect(await read(id)).toMatchObject({
          ...cleared,
          status: 'failed',
          attempt: 2,
          cycle_attempt: 2,
        });
        expect(await lettersFor(id)).toEqual([
          expect.objectContaining({ attempt: 2, reason: 'source_missing' }),
        ]);
        expect(await copies()).toEqual([]);
        expect(await queued()).toEqual([]);
      });

      it('reconciles a terminal copy interrupted before acknowledgment without a second execution', async () => {
        const id = await reserve();
        const raw = JSON.stringify(payload(id));
        await client.rpush(QUEUE_KEY, raw);
        jest
          .spyOn(adapter, 'lrem')
          .mockRejectedValueOnce(new Error('ack unavailable'));
        await terminalWorker().processNextJob();
        const failed = await read(id);
        const saved = await lettersFor(id);
        expect(failed).toMatchObject({
          ...cleared,
          status: 'failed',
          attempt: 1,
          cycle_attempt: 1,
        });
        expect(saved).toEqual([
          expect.objectContaining({
            attempt: 1,
            origin: 'worker',
            reason: 'source_missing',
          }),
        ]);
        expect(await copies()).toEqual([raw]);
        await makeWorker().recoverStuckJobs();
        expect(await copies()).toEqual([]);
        expect(await queued()).toEqual([]);
        expect(await read(id)).toEqual(failed);
        expect(await lettersFor(id)).toEqual(saved);
      });

      it('drains a multi-page backlog after Redis restoration without stranding due rows', async () => {
        const ids: string[] = [];
        for (let i = 0; i < 105; i++) ids.push(await due());
        Object.assign(adapter, { isConnected: false });
        expect(await makeWorker().dispatchDueRetries()).toEqual([]);
        expect(await queued()).toEqual([]);
        expect(
          (await pool.query('SELECT id FROM videos WHERE retry_at IS NULL'))
            .rowCount,
        ).toBe(50);
        Object.assign(adapter, { isConnected: true });
        await pool.query(
          "UPDATE videos SET updated_at=now()-interval '1 minute' WHERE retry_at IS NULL",
        );
        const repaired = await makeWorker().recoverStuckJobs();
        expect(repaired).toHaveLength(50);
        const scheduled = makeWorker();
        const first = await scheduled.dispatchDueRetries();
        const second = await scheduled.dispatchDueRetries();
        expect(first).toHaveLength(50);
        expect(second).toHaveLength(5);
        expect([...repaired, ...first, ...second].sort()).toEqual(ids.sort());
        expect(await scheduled.dispatchDueRetries()).toEqual([]);
        expect((await queued()).map((job) => job.jobId).sort()).toEqual(
          ids.map((id) => dispatchId(id, 2)).sort(),
        );
        const rows = await pool.query('SELECT * FROM videos');
        expect(rows.rowCount).toBe(ids.length);
        for (const row of rows.rows) {
          expect(row).toMatchObject({
            status: 'uploaded',
            enqueue_state: 'enqueued',
            active_job_id: dispatchId(row.id, 2),
            retry_at: null,
            attempt: 2,
            cycle_attempt: 2,
          });
        }
        expect(
          (await pool.query('SELECT video_id FROM transcode_dead_letters'))
            .rows,
        ).toEqual([]);
        expect(await copies()).toEqual([]);
      }, 60000);
    });

    describe('Goal 1.2 D dead-letter operations', () => {
      const original = process.env;
      const marker = 'synthetic-sensitive-' + randomUUID();
      const letters = async () =>
        (
          await pool.query(
            'SELECT * FROM transcode_dead_letters ORDER BY attempt',
          )
        ).rows;
      const quarantine = async () =>
        (await pool.query('SELECT * FROM transcode_quarantine')).rows;
      const copies = () => client.lrange(PROCESSING_QUEUE_KEY, 0, -1);
      const digest = (raw: string) =>
        createHash('sha256').update(raw).digest('hex');
      const enablePurge = () => {
        process.env.TRANSCODE_DLQ_PURGE_ENABLED = 'true';
      };
      beforeEach(() => {
        process.env = { ...original, TRANSCODE_RETRY_ENABLED: 'true' };
        delete process.env.TRANSCODE_DLQ_PURGE_ENABLED;
      });
      afterEach(() => {
        process.env = original;
        jest.restoreAllMocks();
      });

      it('keeps failures open until one current owner wins, preserving earlier history and using fresh metadata', async () => {
        const id = await reserve(3);
        await processing(id, true);
        const service = makeWorker();
        const owner = new VideoService(db, storage as any, service);
        await expect(
          service.markWorkerJobFailed(id, new Error(marker), 3, 'owner'),
        ).resolves.toBe(true);
        const open = await letters();
        expect(open).toEqual([
          expect.objectContaining({
            attempt: 3,
            reason: 'unknown',
            resolved_at: null,
          }),
        ]);
        expect(JSON.stringify(open)).not.toContain(marker);
        expect((await read(id)).last_error).not.toContain(marker);
        await service.dispatchDueRetries();
        await service.recoverStuckJobs();
        expect(await queued()).toEqual([]);
        await pool.query(
          "UPDATE videos SET user_id='current', storage_key='fresh.mp4' WHERE id=$1",
          [id],
        );
        await expect(owner.retryTranscode(id, 'owner')).rejects.toMatchObject({
          status: 404,
        });
        expect(await letters()).toEqual(open);
        expect(await queued()).toEqual([]);
        const results = await Promise.allSettled([
          owner.retryTranscode(id, 'current'),
          owner.retryTranscode(id, 'current'),
        ]);
        expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
        expect(results.filter((r) => r.status === 'rejected')).toEqual([
          expect.objectContaining({
            reason: expect.objectContaining({ status: 400 }),
          }),
        ]);
        expect(await queued()).toEqual([
          expect.objectContaining({
            videoId: id,
            userId: 'current',
            storageKey: 'fresh.mp4',
            attempt: 4,
            jobId: dispatchId(id, 4),
          }),
        ]);
        const resolved = await letters();
        expect(resolved).toEqual([
          {
            ...open[0],
            resolved_at: expect.any(Date),
            replacement_attempt: 4,
          },
        ]);
        await processing(id, true);
        await service.markWorkerJobFailed(id, new Error(marker), 4, 'owner');
        expect(await letters()).toEqual([
          resolved[0],
          expect.objectContaining({ attempt: 4, resolved_at: null }),
        ]);
        await pool.query('DELETE FROM videos WHERE id=$1', [id]);
        expect(await letters()).toEqual([]);
      });

      it('commits digest-only evidence before removal and deduplicates a failed acknowledgment across worker and sweep', async () => {
        const id = await reserve();
        const before = await read(id);
        const raw = JSON.stringify({ ...payload(id), jobId: marker });
        const remove = jest.spyOn(adapter, 'lrem');
        let atRemoval: unknown[] = [];
        remove.mockImplementationOnce(async () => {
          atRemoval = await quarantine();
          throw new Error(marker);
        });
        await client.rpush(QUEUE_KEY, raw);
        await makeWorker().processNextJob();
        expect(atRemoval).toEqual([
          {
            digest: digest(raw),
            created_at: expect.any(Date),
            source: 'processing',
            reason: 'malformed',
          },
        ]);
        expect(await copies()).toEqual([raw]);
        await client.rpush(PROCESSING_QUEUE_KEY, raw);
        await makeWorker().recoverStuckJobs();
        expect(await copies()).toEqual([]);
        expect(await quarantine()).toEqual(atRemoval);
        expect(await letters()).toEqual([]);
        expect(await read(id)).toEqual(before);
        expect(await queued()).toEqual([]);
      });

      it('retains malformed copies during evidence write failures, then quarantines without replay or raw logging', async () => {
        const raw = '{' + marker;
        const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
        const error = jest
          .spyOn(Logger.prototype, 'error')
          .mockImplementation();
        const log = jest.spyOn(Logger.prototype, 'log').mockImplementation();
        await pool.query('ALTER TABLE transcode_quarantine RENAME TO paused');
        await client.rpush(QUEUE_KEY, raw);
        const service = makeWorker();
        await service.processNextJob();
        expect(await copies()).toEqual([raw]);
        await service.recoverStuckJobs();
        expect(await copies()).toEqual([raw]);
        await pool.query('ALTER TABLE paused RENAME TO transcode_quarantine');
        await service.recoverStuckJobs();
        expect(await copies()).toEqual([]);
        expect(await quarantine()).toEqual([
          expect.objectContaining({ digest: digest(raw) }),
        ]);
        expect(await queued()).toEqual([]);
        expect(
          JSON.stringify([warn.mock.calls, error.mock.calls, log.mock.calls]),
        ).not.toContain(marker);
      });

      it('quarantines invalid UUIDs before lock acquisition and distinguishes obsolete and legacy deliveries', async () => {
        const id = await reserve(2);
        await processing(id, true);
        const current = await read(id);
        const invalid = JSON.stringify(payload(marker));
        const legacy = JSON.stringify({
          videoId: id,
          attempts: 2,
          storageKey: 'raw.mp4',
          resolutions: ['720p'],
        });
        const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
        const error = jest
          .spyOn(Logger.prototype, 'error')
          .mockImplementation();
        const log = jest.spyOn(Logger.prototype, 'log').mockImplementation();
        const lock = jest.spyOn(adapter, 'setnxWithExpiry');
        await client.rpush(QUEUE_KEY, invalid);
        await makeWorker().processNextJob();
        expect(lock).not.toHaveBeenCalled();
        expect(await copies()).toEqual([]);
        await client.rpush(
          PROCESSING_QUEUE_KEY,
          invalid,
          JSON.stringify(payload(id, 1)),
          legacy,
        );
        await makeWorker().recoverStuckJobs();
        expect(await copies()).toEqual([legacy]);
        expect(await quarantine()).toEqual([
          expect.objectContaining({ digest: digest(invalid) }),
        ]);
        expect(await read(id)).toEqual(current);
        expect(
          JSON.stringify([warn.mock.calls, error.mock.calls, log.mock.calls]),
        ).not.toContain(marker);
      });

      it('does not expose raw Redis removal errors and retains evidence for retry', async () => {
        const raw = '{' + marker;
        const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
        jest.spyOn(client, 'lrem').mockRejectedValueOnce(new Error(marker));
        await client.rpush(QUEUE_KEY, raw);
        await makeWorker().processNextJob();
        expect(await copies()).toEqual([raw]);
        const saved = await quarantine();
        expect(saved).toEqual([
          expect.objectContaining({ digest: digest(raw) }),
        ]);
        expect(JSON.stringify(warn.mock.calls)).not.toContain(marker);
        await makeWorker().recoverStuckJobs();
        expect(await copies()).toEqual([]);
        expect(await quarantine()).toEqual(saved);
      });

      it('records empty deliveries and reconciles zero removals', async () => {
        jest.spyOn(adapter, 'lrem').mockResolvedValueOnce(0);
        await client.rpush(QUEUE_KEY, '');
        await makeWorker().processNextJob();
        expect(await copies()).toEqual(['']);
        await makeWorker().recoverStuckJobs();
        expect(await copies()).toEqual([]);
        expect(await quarantine()).toEqual([
          expect.objectContaining({ digest: digest('') }),
        ]);
      });

      it('preserves evidence while paused and deletes only expired resolved and quarantine rows in bounded batches', async () => {
        const id = await seed('uploaded', 0);
        await pool.query(
          "UPDATE videos SET status='failed',attempt=103,cycle_attempt=1 WHERE id=$1",
          [id],
        );
        await pool.query(
          `
          INSERT INTO transcode_dead_letters
            (video_id, attempt, cycle_attempt, origin, reason, created_at, resolved_at, replacement_attempt)
          SELECT $1, n, 1, 'worker', 'unknown', now() - interval '60 days',
            CASE WHEN n <= 101 THEN now() - interval '30 days 1 minute'
                 WHEN n = 102 THEN now() - interval '30 days' + interval '1 minute' END,
            CASE WHEN n < 103 THEN n + 1 END
          FROM generate_series(1,103) n`,
          [id],
        );
        await pool.query(`
          INSERT INTO transcode_quarantine (digest, source, reason, created_at)
          SELECT lpad(n::text,64,'0'), 'processing', 'malformed',
            CASE WHEN n <= 101 THEN now() - interval '7 days 1 minute'
                 ELSE now() - interval '7 days' + interval '1 minute' END
          FROM generate_series(1,102) n`);
        const service = makeWorker();
        const processor = new TranscoderProcessor(service);
        process.env.APP_ROLE = 'worker';
        await processor.handleEvidenceRetention();
        enablePurge();
        delete process.env.TRANSCODE_RETRY_ENABLED;
        await processor.handleEvidenceRetention();
        process.env.TRANSCODE_RETRY_ENABLED = 'true';
        process.env.APP_ROLE = 'api';
        await processor.handleEvidenceRetention();
        expect(await letters()).toHaveLength(103);
        expect(await quarantine()).toHaveLength(102);
        process.env.APP_ROLE = 'monolith';
        await processor.handleEvidenceRetention();
        expect(await letters()).toHaveLength(3);
        expect(await quarantine()).toHaveLength(2);
        process.env.APP_ROLE = 'worker';
        await processor.handleEvidenceRetention();
        expect(await letters()).toEqual([
          expect.objectContaining({ attempt: 102, replacement_attempt: 103 }),
          expect.objectContaining({ attempt: 103, resolved_at: null }),
        ]);
        expect(await quarantine()).toEqual([
          expect.objectContaining({ digest: '102'.padStart(64, '0') }),
        ]);
        expect((await read(id)).status).toBe('failed');
        expect(await queued()).toEqual([]);
      });

      it('keeps purging off by default and prevents overlapping local scans', async () => {
        const service = makeWorker();
        const processor = new TranscoderProcessor(service);
        process.env.APP_ROLE = 'worker';
        const purge = jest.spyOn(service, 'purgeExpiredEvidence');
        await processor.handleEvidenceRetention();
        expect(purge).not.toHaveBeenCalled();
        enablePurge();
        let rejectScan!: (error: Error) => void;
        purge.mockImplementationOnce(
          () =>
            new Promise((_, reject) => {
              rejectScan = reject;
            }),
        );
        const first = processor.handleEvidenceRetention();
        await processor.handleEvidenceRetention();
        expect(purge).toHaveBeenCalledTimes(1);
        rejectScan(new Error(marker));
        await first;
        await processor.handleEvidenceRetention();
        expect(purge).toHaveBeenCalledTimes(2);
      });
    });

    describe('Goal 1.2 C guarded scheduling', () => {
      const original = process.env;
      beforeEach(() => {
        process.env = { ...original, TRANSCODE_RETRY_ENABLED: 'true' };
      });
      afterEach(() => {
        process.env = original;
      });
      const letters = async () =>
        (
          await pool.query(
            'SELECT * FROM transcode_dead_letters ORDER BY attempt',
          )
        ).rows;
      async function schedule(when = '-1 minute') {
        const id = await reserve(2);
        await pool.query(
          "UPDATE videos SET enqueue_state='pending',active_job_id=null,enqueued_at=null,updated_at=clock_timestamp()-interval '1 hour',retry_at=statement_timestamp()+$2::interval WHERE id=$1",
          [id, when],
        );
        return id;
      }

      it('admits the exact deadline and later, through both reservation guards', async () => {
        const id = await schedule();
        await pool.query(
          "UPDATE videos SET retry_at='2026-01-01 00:00:00+00' WHERE id=$1",
          [id],
        );
        for (const scheduled of [true, false]) {
          const query = db
            .select({ id: schema.videos.id })
            .from(schema.videos)
            .where(deadlineGuard(scheduled))
            .toSQL();
          expect(query.sql).toContain('statement_timestamp()');
          for (const offset of [-1, 0, 1]) {
            const frozen = query.sql.replaceAll(
              'statement_timestamp()',
              "(timestamptz '2026-01-01 00:00:00+00' + interval '" +
                offset +
                " microseconds')",
            );
            expect((await pool.query(frozen, query.params)).rowCount).toBe(
              offset < 0 ? 0 : 1,
            );
          }
        }
      });

      it('prevents manual, sweep and scheduled bypass under clock skew, through pause and recreation', async () => {
        const id = await schedule('1 minute');
        const before = await read(id);
        const a = makeWorker();
        jest.useFakeTimers({
          doNotFake: [
            'nextTick',
            'setTimeout',
            'setImmediate',
            'setInterval',
            'performance',
          ],
        });
        try {
          jest.setSystemTime(new Date('2100-01-01T00:00:00Z'));
          await expect(
            a.enqueueManualTranscode(id, 'owner'),
          ).rejects.toMatchObject({ status: 409 });
          await expect(video.retryTranscode(id, 'owner')).rejects.toMatchObject(
            { status: 400 },
          );
          expect(await a.enqueueTranscodeJob(payload(id, 2))).toBe(false);
          expect(await a.dispatchDueRetries()).toEqual([]);
          expect(await a.recoverStuckJobs()).toEqual([]);
          expect(await read(id)).toEqual(before);
          delete process.env.TRANSCODE_RETRY_ENABLED;
          await pool.query(
            "UPDATE videos SET retry_at=clock_timestamp()-interval '1 minute' WHERE id=$1",
            [id],
          );
          await expect(
            a.enqueueManualTranscode(id, 'owner'),
          ).rejects.toMatchObject({ status: 409 });
          expect(await a.dispatchDueRetries()).toEqual([]);
          expect(await a.recoverStuckJobs()).toEqual([]);
          expect(await queued()).toEqual([]);
          jest.setSystemTime(new Date('2000-01-01T00:00:00Z'));
          process.env.TRANSCODE_RETRY_ENABLED = 'true';
          const winners = await Promise.all([
            makeWorker().dispatchDueRetries(),
            makeWorker().dispatchDueRetries(),
          ]);
          expect(winners.flat()).toEqual([id]);
          expect(await read(id)).toMatchObject({
            attempt: 2,
            cycle_attempt: 2,
            retry_at: null,
            active_job_id: dispatchId(id, 2),
          });
          expect(await queued()).toEqual([
            expect.objectContaining({ videoId: id, attempt: 2 }),
          ]);
        } finally {
          jest.useRealTimers();
        }
      });

      it('dispatches at most 50 in deadline then ID order, draining the remainder on the next tick', async () => {
        for (let n = 0; n < 52; n++) await schedule();
        await pool.query(
          "UPDATE videos SET retry_at=statement_timestamp()-interval '1 minute'",
        );
        await pool.query(
          "UPDATE videos SET retry_at=retry_at-interval '1 minute' WHERE id=(SELECT id FROM videos ORDER BY id DESC LIMIT 1)",
        );
        const ids = (
          await pool.query('SELECT id FROM videos ORDER BY retry_at,id')
        ).rows.map((row) => row.id);
        const a = makeWorker();
        expect(await a.dispatchDueRetries()).toEqual(ids.slice(0, 50));
        expect(await a.dispatchDueRetries()).toEqual(ids.slice(50));
        expect((await queued()).map((item) => item.videoId)).toEqual(ids);
      });

      it('compensates a zero push and resumes the same attempt without another deadline', async () => {
        const id = await schedule();
        jest.spyOn(adapter, 'rpush').mockResolvedValueOnce(0);
        expect(await makeWorker().dispatchDueRetries()).toEqual([]);
        expect(await read(id)).toMatchObject({
          attempt: 2,
          cycle_attempt: 2,
          enqueue_state: 'pending',
          active_job_id: null,
          retry_at: null,
        });
        expect(await queued()).toEqual([]);
        expect(await makeWorker().dispatchDueRetries()).toEqual([]);
        await makeWorker().enqueueManualTranscode(id, 'owner');
        expect(await queued()).toEqual([
          expect.objectContaining({ jobId: dispatchId(id, 2) }),
        ]);
      });

      it('schedules two worker retries, fences old callbacks and records only the exhausted attempt', async () => {
        const id = await reserve();
        await pool.query(
          'UPDATE videos SET attempt=4,active_job_id=$2 WHERE id=$1',
          [id, dispatchId(id, 4)],
        );
        await client.rpush(QUEUE_KEY, JSON.stringify(payload(id, 4)));
        const downloadObjectToFile = jest
          .fn()
          .mockRejectedValue(new StorageTransferError('timeout'));
        for (const attempt of [4, 5, 6]) {
          const worker = makeWorker(
            { downloadObjectToFile },
            { terminateActiveProcess: jest.fn() },
          );
          const start = (
            await pool.query('SELECT clock_timestamp() AS instant')
          ).rows[0].instant;
          await worker.processNextJob();
          expect(downloadObjectToFile).toHaveBeenCalledTimes(attempt - 3);
          expect(await client.llen(PROCESSING_QUEUE_KEY)).toBe(0);
          expect(await queued()).toEqual([]);
          const row = await read(id);
          await expect(signed(id, attempt, 'failed')).resolves.toMatchObject({
            success: false,
          });
          expect(await read(id)).toEqual(row);
          if (attempt === 6) {
            expect(row).toMatchObject({
              ...cleared,
              status: 'failed',
              attempt: 6,
              cycle_attempt: 3,
              retry_at: null,
            });
            expect(await letters()).toEqual([
              expect.objectContaining({
                origin: 'worker',
                reason: 'timeout',
                attempt: 6,
                cycle_attempt: 3,
              }),
            ]);
            break;
          }
          const end = (await pool.query('SELECT clock_timestamp() AS instant'))
            .rows[0].instant;
          const min = attempt === 4 ? 15000 : 30000;
          expect(row).toMatchObject({
            ...cleared,
            status: 'uploaded',
            attempt: attempt + 1,
            cycle_attempt: attempt - 2,
          });
          expect(row.retry_at.getTime()).toBeGreaterThanOrEqual(
            start.getTime() + min,
          );
          expect(row.retry_at.getTime()).toBeLessThanOrEqual(
            end.getTime() + 2 * min,
          );
          expect(await letters()).toEqual([]);
          expect(await worker.dispatchDueRetries()).toEqual([]);
          await pool.query(
            "UPDATE videos SET retry_at=clock_timestamp()-interval '1 second' WHERE id=$1",
            [id],
          );
          expect(await makeWorker().dispatchDueRetries()).toEqual([id]);
        }
      });

      it('serializes lease recovery against renewals and competing sweepers without pushing immediately', async () => {
        const active = await reserve(),
          expired = await reserve(),
          exhausted = await reserve(3);
        await processing(active, true);
        await processing(expired, false);
        await processing(exhausted, false);
        const [a, b, renewed] = await Promise.all([
          makeWorker().recoverStuckJobs(),
          makeWorker().recoverStuckJobs(),
          db
            .update(schema.videos)
            .set({ heartbeat_lease: leaseExpiry(active) })
            .where(workerGuard(active, 1, 'owner'))
            .returning({ id: schema.videos.id }),
        ]);
        expect([...a, ...b].sort()).toEqual([expired, exhausted].sort());
        expect(renewed).toEqual([{ id: active }]);
        expect(await read(active)).toMatchObject({
          status: 'processing',
          attempt: 1,
          active_job_id: 'owner',
        });
        const replacement = await read(expired);
        expect(replacement).toMatchObject({
          ...cleared,
          status: 'uploaded',
          attempt: 2,
          cycle_attempt: 2,
          retry_at: expect.any(Date),
        });
        expect(await makeWorker().recoverStuckJobs()).toEqual([]);
        expect(await read(expired)).toEqual(replacement);
        expect(await queued()).toEqual([]);
        expect(await letters()).toEqual([
          expect.objectContaining({
            video_id: exhausted,
            origin: 'sweeper',
            reason: 'lease_expired',
            attempt: 3,
          }),
        ]);
      });

      it('rolls back worker failure and keeps the processing entry when its dead letter cannot commit', async () => {
        const id = await reserve();
        const item = JSON.stringify(payload(id));
        await client.rpush(QUEUE_KEY, item);
        await pool.query(
          'ALTER TABLE transcode_dead_letters ADD CONSTRAINT reject_evidence CHECK (false)',
        );
        const source = {
          downloadObjectToFile: jest
            .fn()
            .mockRejectedValue(new StorageTransferError('source_missing')),
        };
        await makeWorker(source, {
          terminateActiveProcess: jest.fn(),
        }).processNextJob();
        expect(source.downloadObjectToFile).toHaveBeenCalledTimes(1);
        expect(await read(id)).toMatchObject({
          status: 'processing',
          attempt: 1,
          retry_at: null,
        });
        expect(await letters()).toEqual([]);
        expect(await client.lrange(PROCESSING_QUEUE_KEY, 0, -1)).toEqual([
          item,
        ]);
      });

      it('wins one signed terminal write and resolves it transactionally during pause', async () => {
        const id = await reserve();
        await processing(id, false);
        await pool.query(
          'UPDATE videos SET legacy_callback_attempt=attempt WHERE id=$1',
          [id],
        );
        const responses = await Promise.all([
          signed(id, 1, 'failed'),
          signed(id, 1, 'failed'),
        ]);
        expect(
          responses.filter(
            (r) => r.message === 'Transcoding failure registered',
          ),
        ).toHaveLength(1);
        expect(await letters()).toEqual([
          expect.objectContaining({
            origin: 'callback',
            reason: 'callback',
            attempt: 1,
            resolved_at: null,
          }),
        ]);
        delete process.env.TRANSCODE_RETRY_ENABLED;
        await pool.query(
          'ALTER TABLE transcode_dead_letters ADD CONSTRAINT reject_replay CHECK (resolved_at IS NULL)',
        );
        await expect(video.retryTranscode(id, 'owner')).rejects.toThrow();
        expect(await read(id)).toMatchObject({ status: 'failed', attempt: 1 });
        expect(redis.rpush).not.toHaveBeenCalled();
        await pool.query(
          'ALTER TABLE transcode_dead_letters DROP CONSTRAINT reject_replay',
        );
        await video.retryTranscode(id, 'owner');
        expect(await letters()).toEqual([
          expect.objectContaining({
            resolved_at: expect.any(Date),
            replacement_attempt: 2,
          }),
        ]);
        expect(redis.rpush).toHaveBeenCalledTimes(1);
      });

      it('refuses stale owners and stops at the SQL integer limit without wraparound', async () => {
        const id = await reserve();
        await processing(id, true);
        await pool.query('UPDATE videos SET attempt=$2 WHERE id=$1', [
          id,
          MAX_ATTEMPT,
        ]);
        const error = new StorageTransferError('timeout');
        expect(
          await worker.markWorkerJobFailed(id, error, MAX_ATTEMPT, 'stale'),
        ).toBe(false);
        expect(await letters()).toEqual([]);
        expect(
          await worker.markWorkerJobFailed(id, error, MAX_ATTEMPT, 'owner'),
        ).toBe(true);
        expect(await read(id)).toMatchObject({
          status: 'failed',
          attempt: MAX_ATTEMPT,
          retry_at: null,
        });
        expect(await letters()).toEqual([
          expect.objectContaining({
            origin: 'worker',
            attempt: MAX_ATTEMPT,
            reason: 'timeout',
          }),
        ]);
        await expect(video.retryTranscode(id, 'owner')).rejects.toMatchObject({
          status: 400,
        });
      });
      it.each([null, '   ', '\t', '\u00a0'])(
        'terminates an expired attempt with unusable source %j',
        async (key) => {
          const id = await reserve();
          await processing(id, false);
          await pool.query('UPDATE videos SET storage_key=$2 WHERE id=$1', [
            id,
            key,
          ]);
          await makeWorker().recoverStuckJobs();
          expect(await read(id)).toMatchObject({
            status: 'failed',
            attempt: 1,
            retry_at: null,
          });
          expect(await letters()).toEqual([
            expect.objectContaining({
              video_id: id,
              origin: 'sweeper',
              reason: 'source_missing',
            }),
          ]);
          const failed = await read(id);
          const evidence = await letters();
          await expect(video.retryTranscode(id, 'owner')).rejects.toMatchObject(
            {
              status: 400,
            },
          );
          expect(await read(id)).toEqual(failed);
          expect(await letters()).toEqual(evidence);
          expect(evidence[0].resolved_at).toBeNull();
          expect(redis.rpush).not.toHaveBeenCalled();
          expect(await queued()).toEqual([]);
        },
      );

      it('recovers caches and locks after six socket failures without replaying offline commands', async () => {
        // Only the test adapter sees these failures. Never interrupt the shared server.
        const endpoint = new URL(process.env.JOB_LIFECYCLE_REDIS_URL!);
        let connections = 0;
        const proxy = createServer((socket) => {
          if (++connections <= 6) return socket.destroy();
          const upstream = createConnection(
            Number(endpoint.port || 6379),
            endpoint.hostname.replace(/^\[|\]$/g, ''),
          );
          upstream.on('error', () => socket.destroy());
          socket.on('error', () => upstream.destroy());
          socket.on('close', () => upstream.destroy());
          socket.pipe(upstream).pipe(socket);
        });
        proxy.listen(0, '127.0.0.1');
        await once(proxy, 'listening');
        const port = (proxy.address() as AddressInfo).port;
        const service = new RedisService(
          new ConfigService({
            redis: {
              host: '127.0.0.1',
              port,
              password: decodeURIComponent(endpoint.password),
            },
          }),
        );
        const key = namespace + ':cache';
        try {
          service.onModuleInit();
          const connection = (service as unknown as { client: Redis }).client;
          expect(connection.options).toMatchObject({
            enableOfflineQueue: false,
            maxRetriesPerRequest: 0,
            autoResendUnfulfilledCommands: false,
          });
          const strategy = connection.options.retryStrategy!;
          const retries: number[] = [];
          // Exercise the production strategy for every real reconnect. Only shorten the timer.
          connection.options.retryStrategy = (attempt) => {
            retries.push(attempt);
            const wait = strategy(attempt);
            return typeof wait === 'number' ? 15 : wait;
          };
          expect(await service.set(key, 'stale', 30)).toBe(false);
          for (let n = 0; n < 200 && !service.isHealthy(); n++) await delay(20);
          expect(retries).toContain(6);
          expect(await service.ping()).toBe(true);
          expect(await service.get(key)).toBeNull();
          expect(await service.set(key, 'fresh', 30)).toBe(true);
          expect(await service.get(key)).toBe('fresh');
          expect(await service.del(key)).toBe(true);
          expect(await service.setnxWithExpiry(key, 'token', 30)).toBe(true);
          expect(await service.releaseLock(key, 'token')).toBe(true);
          const cap = strategy(100);
          expect(cap).toBeGreaterThanOrEqual(15000);
          expect(cap).toBeLessThanOrEqual(30000);
          await service.onApplicationShutdown();
          expect(strategy(7)).toBeNull();
          expect(service.isHealthy()).toBe(false);
        } finally {
          await service.onApplicationShutdown();
          proxy.close();
        }
      });
    });

    it('keeps an interrupted move until the database recovers, then acknowledges a lost push response without duplicating', async () => {
      const id = await reserve();
      const item = JSON.stringify(payload(id));
      await client.rpush(QUEUE_KEY, item);
      const service = makeWorker();
      jest.spyOn(db, 'update').mockImplementationOnce(() => {
        throw new Error('database unavailable during claim');
      });
      await service.processNextJob();
      expect(await client.lrange(PROCESSING_QUEUE_KEY, 0, -1)).toEqual([item]);
      expect(await read(id)).toMatchObject({ status: 'uploaded', attempt: 1 });
      jest
        .spyOn(adapter, 'rpush')
        .mockImplementationOnce(async (key, value) => {
          await client.rpush(key, value);
          throw new Error('response lost after Redis accepted write');
        });
      expect(await service.recoverStuckJobs()).toEqual([]);
      expect(await client.llen(QUEUE_KEY)).toBe(1);
      expect(await client.lrange(PROCESSING_QUEUE_KEY, 0, -1)).toEqual([item]);
      expect(await service.recoverStuckJobs()).toEqual([]);
      expect(await queued()).toEqual([
        expect.objectContaining({ videoId: id, attempt: 1 }),
      ]);
      expect(await client.llen(PROCESSING_QUEUE_KEY)).toBe(0);
    });

    it('reaches stale work beyond a full first page of confirmed deliveries', async () => {
      const ids: string[] = [];
      for (let i = 0; i < 51; i++) {
        const id = await reserve();
        await age(id);
        ids.push(id);
      }
      ids.sort();
      const last = ids.pop()!;
      await client.rpush(
        QUEUE_KEY,
        ...ids.map((id) => JSON.stringify(payload(id))),
      );
      expect(await makeWorker().recoverStuckJobs()).toEqual([last]);
      expect((await queued()).map((job) => job.videoId)).toEqual([
        ...ids,
        last,
      ]);
    });

    it('rejects an outdated replay snapshot even if the same dispatch returns to the same state', async () => {
      const id = await reserve();
      await age(id);
      const snapshot = await read(id);
      const inspect = adapter.lrange.bind(adapter);
      jest
        .spyOn(adapter, 'lrange')
        .mockImplementationOnce(async (key, start, stop) => {
          // Simulate a second handoff that restored the same visible fields.
          await pool.query(
            'UPDATE videos SET updated_at=updated_at WHERE id=$1',
            [id],
          );
          return inspect(key, start, stop);
        });
      await expect(makeWorker().recoverStuckJobs()).resolves.toEqual([]);
      expect(await read(id)).toEqual(snapshot);
      expect(await client.llen(QUEUE_KEY)).toBe(0);
      await expect(makeWorker().recoverStuckJobs()).resolves.toEqual([id]);
      expect(await client.llen(QUEUE_KEY)).toBe(1);
    });
    it('replays after lost publication, suppresses exact copies, and keeps ambiguous and live legacy owners', async () => {
      const sweep = makeWorker();
      const id = await reserve(2);
      await age(id);
      const current = payload(id, 2);
      await client.rpush(
        QUEUE_KEY,
        JSON.stringify(payload(id)),
        JSON.stringify({ ...current, storageKey: '' }),
      );
      await expect(sweep.recoverStuckJobs()).resolves.toEqual([id]);
      expect(
        (await queued()).filter(
          (j) => j.attempt === 2 && j.storageKey === 'raw.mp4',
        ),
      ).toHaveLength(1);
      await age(id);
      await client.rpush(PROCESSING_QUEUE_KEY, JSON.stringify(current));
      await expect(sweep.recoverStuckJobs()).resolves.toEqual([]);
      expect(await client.llen(PROCESSING_QUEUE_KEY)).toBe(0);
      expect(await client.llen(QUEUE_KEY)).toBe(3);
      await pool.query("UPDATE videos SET status='processing' WHERE id=$1", [
        id,
      ]);
      await expect(sweep.recoverStuckJobs()).resolves.toEqual([id]);
      expect(await read(id)).toMatchObject({
        status: 'uploaded',
        attempt: 2,
        active_job_id: current.jobId,
      });
      expect(await client.llen(QUEUE_KEY)).toBe(3);
      const other = await reserve();
      await pool.query(
        "UPDATE videos SET status='processing',heartbeat_lease=now()+interval '1 minute' WHERE id=$1",
        [other],
      );
      await age(other);
      const before = await read(other);
      await expect(sweep.recoverStuckJobs()).resolves.toEqual([]);
      expect(await read(other)).toEqual(before);
      await pool.query(
        "UPDATE videos SET active_job_id='unknown',heartbeat_lease=null WHERE id=$1",
        [other],
      );
      const ambiguous = await read(other);
      await expect(sweep.recoverStuckJobs()).resolves.toEqual([]);
      expect(await read(other)).toEqual(ambiguous);
    });

    it('isolates malformed entries from infrastructure failures and retains a replayable copy on zero', async () => {
      const sweep = makeWorker();
      const id = await reserve(3);
      const raw = JSON.stringify(payload(id, 3));
      await client.rpush(PROCESSING_QUEUE_KEY, '{', 'null', raw);
      jest
        .spyOn(adapter, 'get')
        .mockRejectedValueOnce(new Error('read unavailable'));
      await expect(sweep.recoverStuckJobs()).resolves.toEqual([]);
      expect(await client.lrange(PROCESSING_QUEUE_KEY, 0, -1)).toEqual([raw]);
      jest.spyOn(adapter, 'rpush').mockResolvedValueOnce(0);
      await expect(sweep.recoverStuckJobs()).resolves.toEqual([]);
      expect(await client.lrange(PROCESSING_QUEUE_KEY, 0, -1)).toEqual([raw]);
      expect(await client.llen(QUEUE_KEY)).toBe(0);
      await expect(sweep.recoverStuckJobs()).resolves.toEqual([id]);
      expect(await queued()).toEqual([
        expect.objectContaining({ attempt: 3, jobId: dispatchId(id, 3) }),
      ]);
      expect(await client.llen(PROCESSING_QUEUE_KEY)).toBe(0);
    });

    it('repairs a committed retry after a failed push and never increments the exhausted cycle', async () => {
      const sweep = makeWorker();
      const id = await reserve();
      await processing(id, false);
      Object.assign(adapter, { isConnected: false });
      await expect(sweep.recoverStuckJobs()).resolves.toEqual([]);
      expect(await read(id)).toMatchObject({
        status: 'uploaded',
        attempt: 2,
        active_job_id: dispatchId(id, 2),
      });
      Object.assign(adapter, { isConnected: true });
      await age(id);
      const last = await reserve(3);
      await processing(last, false);
      await expect(sweep.recoverStuckJobs()).resolves.toEqual(
        expect.arrayContaining([id, last]),
      );
      expect(await read(last)).toMatchObject({
        ...cleared,
        status: 'failed',
        attempt: 3,
        cycle_attempt: 3,
      });
      expect(await queued()).toEqual([
        expect.objectContaining({ videoId: id, attempt: 2 }),
      ]);
    });

    it('fences concurrent sweepers and protects a renewing worker for 20 rounds', async () => {
      const a = makeWorker(),
        b = makeWorker();
      for (let n = 0; n < 20; n++) {
        const expired = await reserve();
        const active = await reserve();
        await processing(expired, false);
        await processing(active, true);
        const raw = JSON.stringify(payload(active));
        await client.rpush(PROCESSING_QUEUE_KEY, raw);
        const [first, second, renewed] = await Promise.all([
          a.recoverStuckJobs(),
          b.recoverStuckJobs(),
          db
            .update(schema.videos)
            .set({ heartbeat_lease: leaseExpiry(active) })
            .where(workerGuard(active, 1, 'owner'))
            .returning({ id: schema.videos.id }),
        ]);
        expect([...first, ...second]).toEqual([expired]);
        expect(renewed).toEqual([{ id: active }]);
        expect(await read(active)).toMatchObject({
          active_job_id: 'owner',
          status: 'processing',
          attempt: 1,
        });
        expect(await read(expired)).toMatchObject({
          attempt: 2,
          cycle_attempt: 2,
          active_job_id: dispatchId(expired, 2),
        });
        expect(await queued()).toEqual([
          expect.objectContaining({ videoId: expired, attempt: 2 }),
        ]);
        expect(await client.lrange(PROCESSING_QUEUE_KEY, 0, -1)).toEqual([raw]);
        await client.del(QUEUE_KEY, PROCESSING_QUEUE_KEY);
      }
    }, 60000);

    it('uses database time for reservation and compensation under a skewed local clock', async () => {
      const id = await seed('uploaded', 0);
      const sweep = makeWorker();
      jest.useFakeTimers({
        doNotFake: [
          'nextTick',
          'setTimeout',
          'setImmediate',
          'setInterval',
          'performance',
        ],
      });
      try {
        jest.setSystemTime(new Date('2100-01-01T00:00:00Z'));
        jest.spyOn(adapter, 'rpush').mockResolvedValueOnce(0);
        expect(await sweep.enqueueTranscodeJob(payload(id))).toBe(false);
        const check = await pool.query(
          'SELECT enqueue_state,abs(extract(epoch from (updated_at-clock_timestamp())))<10 AS compensated,abs(extract(epoch from (enqueued_at-clock_timestamp())))<10 AS reserved FROM videos WHERE id=$1',
          [id],
        );
        expect(check.rows[0]).toEqual({
          enqueue_state: 'pending',
          compensated: true,
          reserved: true,
        });
      } finally {
        jest.useRealTimers();
      }
    });

    it('uses the claimed source and resolutions when a valid identity carries stale metadata', async () => {
      const id = await reserve();
      const downloadObjectToFile = jest.fn(
        async (_key: string, file: string) => {
          writeFileSync(file, 'source');
          return true;
        },
      );
      const selectRenditions = jest.fn(() => {
        throw new Error('stop at selection');
      });
      const service = makeWorker(
        { downloadObjectToFile },
        {
          terminateActiveProcess: jest.fn(),
          probeMedia: jest.fn().mockResolvedValue({}),
          selectRenditions,
        },
      );
      await client.rpush(
        QUEUE_KEY,
        JSON.stringify({
          ...payload(id),
          storageKey: 'stale.mp4',
          resolutions: ['360p'],
        }),
      );
      await service.processNextJob();
      expect(downloadObjectToFile).toHaveBeenCalledWith(
        'raw.mp4',
        expect.any(String),
        true,
      );
      expect(selectRenditions).toHaveBeenCalledWith({}, ['720p']);
      expect(await read(id)).toMatchObject({ status: 'failed' });
      expect(await client.llen(PROCESSING_QUEUE_KEY)).toBe(0);
    });

    it('keeps a shutdown handoff discoverable across a concurrent sweep for 20 rounds', async () => {
      const sweep = makeWorker();
      for (let round = 0; round < 20; round++) {
        const id = await reserve(3);
        await client.rpush(QUEUE_KEY, JSON.stringify(payload(id, 3)));
        const downloadObjectToFile = jest.fn(async (): Promise<boolean> => {
          await Promise.all([
            service.shutdown('SIGTERM'),
            sweep.recoverStuckJobs(),
          ]);
          throw new Error('interrupted at download');
        });
        const service = makeWorker(
          { downloadObjectToFile },
          { terminateActiveProcess: jest.fn() },
        );
        if (round % 2 === 0)
          jest.spyOn(adapter, 'rpush').mockResolvedValueOnce(0);
        await service.processNextJob();
        expect(downloadObjectToFile).toHaveBeenCalledTimes(1);
        if (round % 2 === 0)
          expect(await client.llen(PROCESSING_QUEUE_KEY)).toBe(1);
        await sweep.recoverStuckJobs();
        expect(await read(id)).toMatchObject({
          status: 'uploaded',
          attempt: 3,
          cycle_attempt: 3,
          heartbeat_lease: null,
          active_job_id: dispatchId(id, 3),
        });
        expect(await queued()).toEqual([
          expect.objectContaining({
            videoId: id,
            attempt: 3,
            jobId: dispatchId(id, 3),
          }),
        ]);
        expect(await client.llen(PROCESSING_QUEUE_KEY)).toBe(0);
        await client.del(QUEUE_KEY);
      }
    }, 60000);
  });
});
