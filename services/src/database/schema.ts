import { sql } from 'drizzle-orm';
import {
  pgTable,
  uuid,
  timestamp,
  text,
  integer,
  boolean,
  bigint,
  jsonb,
  index,
  uniqueIndex,
  primaryKey,
  check,
} from 'drizzle-orm/pg-core';

export const VideoStatusEnum = [
  'uploading',
  'uploaded',
  'processing',
  'ready',
  'failed',
] as const;
export type VideoStatus = (typeof VideoStatusEnum)[number];

export const EnqueueStateEnum = ['pending', 'enqueued', 'processing'] as const;
export type EnqueueState = (typeof EnqueueStateEnum)[number];

export const api_key = pgTable(
  'api_key',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    user_id: text('user_id').notNull(),
    prefix: text('prefix').notNull(),
    value: text('value').notNull(),
    created_at: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    last_used_at: timestamp('last_used_at', { withTimezone: true }),
    revoked_at: timestamp('revoked_at', { withTimezone: true }),
  },
  (table) => [index('api_key_user_id_idx').on(table.user_id)],
);

export const playlist = pgTable(
  'playlist',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    user_id: text('user_id').notNull(),
    name: text('name').notNull(),
    description: text('description'),
    playlist_limit: integer('playlist_limit').default(10).notNull(),
    total_videos: integer('total_videos').default(0).notNull(),
    created_at: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [index('playlist_user_id_idx').on(table.user_id)],
);

export const videos = pgTable(
  'videos',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    user_id: text('user_id').notNull(),
    playlist_id: uuid('playlist_id').references(() => playlist.id, {
      onDelete: 'set null',
    }),
    title: text('title').notNull(),
    slug: text('slug').notNull(),
    description: text('description'),
    tags: jsonb('tags').$type<string[]>().default([]).notNull(),
    storage_key: text('storage_key'),
    bucket_id: text('bucket_id'),
    size: bigint('size', { mode: 'bigint' }).notNull(),
    estimated_transcoded_size: bigint('estimated_transcoded_size', {
      mode: 'bigint',
    }).notNull(),
    duration: integer('duration').default(0).notNull(),
    status: text('status').$type<VideoStatus>().default('uploading').notNull(),
    resolutions: jsonb('resolutions')
      .$type<string[]>()
      .default(['720p'])
      .notNull(),
    thumbnail_url: text('thumbnail_url'),
    generate_subtitles: boolean('generate_subtitles').default(false).notNull(),
    include_watermark: boolean('include_watermark').default(false).notNull(),
    master_m3u8_key: text('master_m3u8_key'),
    expected_generation_id: uuid('expected_generation_id'),
    legacy_callback_attempt: integer('legacy_callback_attempt'),
    transcoded_size: bigint('transcoded_size', { mode: 'bigint' }),
    /**
     * Dual-state active job tracking identifier:
     * - 'pending': null (no active dispatch or worker execution)
     * - 'enqueued': holds stable dispatch identifier (vdr_job_<videoId>_<attempt>) to prevent duplicate enqueueing
     * - 'processing': holds active worker's private UUID lockToken to fence out stale worker writes and lease renewals
     * - 'ready' / 'failed': null (terminal states)
     */
    active_job_id: text('active_job_id'),
    // Global per-video identity fences deliveries and callbacks across manual retries.
    attempt: integer('attempt').default(0).notNull(),
    // Only this budget counter restarts on an authorized retry.
    cycle_attempt: integer('cycle_attempt').default(0).notNull(),
    enqueue_state: text('enqueue_state')
      .$type<EnqueueState>()
      .default('pending')
      .notNull(),
    enqueued_at: timestamp('enqueued_at', { withTimezone: true }),
    heartbeat_lease: timestamp('heartbeat_lease', { withTimezone: true }),
    // Null keeps existing dispatch semantics. Phase B does not schedule work.
    retry_at: timestamp('retry_at', { withTimezone: true }),
    last_error: text('last_error'),
    created_at: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    updated_at: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    check(
      'videos_job_cycle_check',
      sql`(${table.attempt} = 0 AND ${table.cycle_attempt} = 0 AND ${table.status} IN ('uploading', 'uploaded') AND ${table.enqueue_state} = 'pending') OR (${table.cycle_attempt} BETWEEN 1 AND 3 AND ${table.attempt} >= ${table.cycle_attempt} AND ${table.status} <> 'uploading')`,
    ),
    check(
      'videos_retry_at_check',
      sql`${table.retry_at} IS NULL OR (
        isfinite(${table.retry_at}) AND ${table.status} = 'uploaded'
        AND ${table.enqueue_state} = 'pending' AND ${table.cycle_attempt} >= 2
        AND ${table.active_job_id} IS NULL AND ${table.heartbeat_lease} IS NULL
        AND ${table.enqueued_at} IS NULL
      )`,
    ),
    index('videos_retry_due_idx')
      .on(table.retry_at, table.id)
      .where(sql`${table.retry_at} IS NOT NULL`),
    index('videos_user_id_idx').on(table.user_id),
    index('videos_playlist_id_idx').on(table.playlist_id),
    index('videos_status_idx').on(table.status),
    index('videos_enqueue_state_idx').on(table.enqueue_state),
  ],
);

// No free-text diagnostics or queue payloads. Preserve causes even when the
// video's mutable last_error is cleared. Non-execution failures are excluded.
const terminalReasons = [
  'timeout',
  'reset',
  'throttled',
  'provider_unavailable',
  'source_missing',
  'configuration',
  'unknown',
  'invalid_media',
  'unsupported',
  'callback',
  'lease_expired',
] as const;

export const transcode_dead_letters = pgTable(
  'transcode_dead_letters',
  {
    video_id: uuid('video_id')
      .notNull()
      .references(() => videos.id, { onDelete: 'cascade' }),
    attempt: integer('attempt').notNull(),
    cycle_attempt: integer('cycle_attempt').notNull(),
    origin: text('origin', { enum: ['worker', 'callback', 'sweeper'] }).notNull(),
    reason: text('reason', { enum: terminalReasons }).notNull(),
    created_at: timestamp('created_at', { withTimezone: true })
      .default(sql`clock_timestamp()`)
      .notNull(),
    resolved_at: timestamp('resolved_at', { withTimezone: true }),
    replacement_attempt: integer('replacement_attempt'),
  },
  (table) => [
    // The leading video_id also supports cascading deletes.
    primaryKey({ columns: [table.video_id, table.attempt] }),
    check(
      'transcode_dead_letters_cycle_check',
      sql`${table.cycle_attempt} BETWEEN 1 AND 3 AND ${table.attempt} >= ${table.cycle_attempt}`,
    ),
    check(
      'transcode_dead_letters_origin_check',
      sql`${table.origin} IN ('worker', 'callback', 'sweeper')`,
    ),
    // These are static DDL literals. Drizzle otherwise emits unbound parameters.
    check(
      'transcode_dead_letters_reason_check',
      sql`${table.reason} IN (${sql.join(terminalReasons.map((reason) => sql`${reason}`), sql`, `)})`.inlineParams(),
    ),
    check(
      'transcode_dead_letters_resolution_check',
      sql`isfinite(${table.created_at}) AND (
        (${table.resolved_at} IS NULL AND ${table.replacement_attempt} IS NULL)
        OR (${table.resolved_at} IS NOT NULL AND isfinite(${table.resolved_at})
          AND ${table.resolved_at} >= ${table.created_at}
          AND ${table.replacement_attempt} IS NOT NULL
          AND ${table.replacement_attempt} = ${table.attempt}::bigint + 1)
      )`,
    ),
    index('transcode_dead_letters_open_idx')
      .on(table.created_at, table.video_id, table.attempt)
      .where(sql`${table.resolved_at} IS NULL`),
    index('transcode_dead_letters_retention_idx')
      .on(table.resolved_at, table.video_id, table.attempt)
      .where(sql`${table.resolved_at} IS NOT NULL`),
  ],
);

export const transcode_quarantine = pgTable(
  'transcode_quarantine',
  {
    digest: text('digest').notNull(),
    source: text('source', { enum: ['queue', 'processing'] }).notNull(),
    reason: text('reason', { enum: ['malformed'] }).notNull(),
    created_at: timestamp('created_at', { withTimezone: true })
      .default(sql`clock_timestamp()`)
      .notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.digest, table.source, table.reason] }),
    check(
      'transcode_quarantine_digest_check',
      sql`${table.digest} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      'transcode_quarantine_source_check',
      sql`${table.source} IN ('queue', 'processing')`,
    ),
    check('transcode_quarantine_reason_check', sql`${table.reason} = 'malformed'`),
    check('transcode_quarantine_time_check', sql`isfinite(${table.created_at})`),
    index('transcode_quarantine_retention_idx')
      .on(table.created_at, table.digest, table.source, table.reason),
  ],
);

export const player_settings = pgTable(
  'player_settings',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    user_id: text('user_id').notNull().unique(),
    primary_color: text('primary_color').default('#2563eb').notNull(),
    control_bar_bg: text('control_bar_bg')
      .default('rgba(0, 0, 0, 0.7)')
      .notNull(),
    play_icon_style: text('play_icon_style').default('default').notNull(),
    watermark_url: text('watermark_url'),
    watermark_position: text('watermark_position')
      .default('top-right')
      .notNull(),
    watermark_opacity: integer('watermark_opacity').default(80).notNull(),
    enable_subtitles: boolean('enable_subtitles').default(true).notNull(),
    enabled_controls: jsonb('enabled_controls')
      .$type<string[]>()
      .default([
        'Play / Pause',
        '10s Backward',
        '10s Forward',
        'Full Screen',
        'Captions',
        'Volume',
        'Mute',
      ])
      .notNull(),
    created_at: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    updated_at: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [index('player_settings_user_id_idx').on(table.user_id)],
);

export const video_views = pgTable(
  'video_views',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    video_id: uuid('video_id')
      .references(() => videos.id, { onDelete: 'cascade' })
      .notNull(),
    user_id: text('user_id').notNull(),
    viewer_session_id: text('viewer_session_id').notNull(),
    watch_duration_seconds: integer('watch_duration_seconds')
      .default(0)
      .notNull(),
    total_segments_requested: integer('total_segments_requested')
      .default(0)
      .notNull(),
    country: text('country').default('Unknown').notNull(),
    browser: text('browser').default('Unknown').notNull(),
    device: text('device').default('desktop').notNull(),
    referrer: text('referrer').default('direct').notNull(),
    created_at: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index('video_views_video_id_idx').on(table.video_id),
    index('video_views_user_id_idx').on(table.user_id),
    index('video_views_created_at_idx').on(table.created_at),
  ],
);

// Evidence is separate from videos so 0009 does not infer historical receipts.
// A session, object inventory or disposal intent may outlive the video row.
const backend = () => text('backend', { enum: ['local', 'r2'] }).notNull();
const recordedAt = () =>
  timestamp('created_at', { withTimezone: true })
    .default(sql`clock_timestamp()`)
    .notNull();
const claimColumns = () => ({
  version: integer('version').default(0).notNull(),
  lease_until: timestamp('lease_until', { withTimezone: true }),
});

export const upload_sessions = pgTable(
  'upload_sessions',
  {
    video_id: uuid('video_id').primaryKey(),
    user_id: text('user_id').notNull(),
    key_digest: text('key_digest'),
    fingerprint: text('fingerprint').notNull(),
    backend: backend(),
    bucket: text('bucket').notNull(),
    object_key: text('object_key').notNull(),
    expected_size: bigint('expected_size', { mode: 'bigint' }).notNull(),
    provider_upload_id: text('provider_upload_id'),
    completion_digest: text('completion_digest'),
    legacy: boolean('legacy').default(false).notNull(),
    ...claimColumns(),
    created_at: recordedAt(),
    closed_at: timestamp('closed_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('upload_sessions_owner_key_idx')
      .on(t.user_id, t.key_digest)
      .where(sql`${t.key_digest} IS NOT NULL`),
    uniqueIndex('upload_sessions_object_idx').on(
      t.backend,
      t.bucket,
      t.object_key,
    ),
    index('upload_sessions_claim_idx')
      .on(t.lease_until, t.video_id)
      .where(sql`${t.closed_at} IS NULL`),
    check(
      'upload_sessions_identity_check',
      sql`
      ${t.user_id} ~ '[^[:space:]]' AND ${t.fingerprint} ~ '^[0-9a-f]{64}$'
      AND (${t.key_digest} IS NULL OR ${t.key_digest} ~ '^[0-9a-f]{64}$')
      AND ${t.expected_size} > 0 AND ${t.backend} IN ('local','r2')
      AND ${t.bucket} ~ '[^[:space:]]' AND ${t.object_key} ~ '[^[:space:]]'
      AND (${t.provider_upload_id} IS NULL OR ${t.provider_upload_id} ~ '[^[:space:]]')`,
    ),
    check(
      'upload_sessions_completion_check',
      sql`${t.completion_digest} IS NULL OR (
        ${t.completion_digest} ~ '^[0-9a-f]{64}$' AND ${t.provider_upload_id} IS NOT NULL
      )`,
    ),
    check(
      'upload_sessions_claim_check',
      sql`
      ${t.version} >= 0 AND isfinite(${t.created_at})
      AND (${t.lease_until} IS NULL OR (isfinite(${t.lease_until}) AND ${t.version} > 0))
      AND (${t.closed_at} IS NULL OR (${t.lease_until} IS NULL
        AND isfinite(${t.closed_at}) AND ${t.closed_at} >= ${t.created_at}))`,
    ),
  ],
);

// Only new, explicitly counted memberships appear here. Absence on a legacy
// video is unknown, not proof that its playlist total was never incremented.
export const playlist_memberships = pgTable(
  'playlist_memberships',
  {
    video_id: uuid('video_id')
      .primaryKey()
      .references(() => videos.id, { onDelete: 'cascade' }),
    playlist_id: uuid('playlist_id')
      .notNull()
      .references(() => playlist.id, { onDelete: 'cascade' }),
    created_at: recordedAt(),
  },
  (t) => [index('playlist_memberships_playlist_idx').on(t.playlist_id)],
);

export const artifact_generations = pgTable(
  'artifact_generations',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    video_id: uuid('video_id').notNull(),
    attempt: integer('attempt').notNull(),
    backend: backend(),
    bucket: text('bucket').notNull(),
    receipt_digest: text('receipt_digest'),
    state: text('state', { enum: ['staged', 'published', 'retired'] })
      .default('staged')
      .notNull(),
    created_at: recordedAt(),
  },
  (t) => [
    index('artifact_generations_video_idx').on(t.video_id, t.attempt),
    uniqueIndex('artifact_generations_published_idx')
      .on(t.video_id)
      .where(sql`${t.state} = 'published'`),
    check(
      'artifact_generations_identity_check',
      sql`
      ${t.attempt} > 0 AND ${t.backend} IN ('local','r2')
      AND ${t.bucket} ~ '[^[:space:]]' AND isfinite(${t.created_at})
      AND ${t.state} IN ('staged','published','retired')`,
    ),
  ],
);

export const artifact_objects = pgTable(
  'artifact_objects',
  {
    generation_id: uuid('generation_id')
      .notNull()
      .references(() => artifact_generations.id),
    relative_path: text('relative_path').notNull(),
    size: bigint('size', { mode: 'bigint' }).notNull(),
    sha256: text('sha256').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.generation_id, t.relative_path] }),
    check(
      'artifact_objects_inventory_check',
      sql`
      ${t.size} > 0 AND ${t.sha256} ~ '^[0-9a-f]{64}$'
      AND ${t.relative_path} ~ '^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*(/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*)*$'`,
    ),
  ],
);

export const cleanup_intents = pgTable(
  'cleanup_intents',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    video_id: uuid('video_id').notNull(),
    backend: backend(),
    bucket: text('bucket').notNull(),
    object_key: text('object_key').notNull(),
    ...claimColumns(),
    created_at: recordedAt(),
    due_at: timestamp('due_at', { withTimezone: true })
      .default(sql`clock_timestamp()`)
      .notNull(),
    completed_at: timestamp('completed_at', { withTimezone: true }),
  },
  (t) => [
    index('cleanup_intents_video_idx').on(t.video_id),
    uniqueIndex('cleanup_intents_object_idx')
      .on(t.backend, t.bucket, t.object_key)
      .where(sql`${t.completed_at} IS NULL`),
    index('cleanup_intents_due_idx')
      .on(t.due_at, t.id)
      .where(sql`${t.completed_at} IS NULL`),
    check(
      'cleanup_intents_identity_check',
      sql`
      ${t.backend} IN ('local','r2') AND ${t.bucket} ~ '[^[:space:]]'
      AND ${t.object_key} ~ '[^[:space:]]' AND isfinite(${t.due_at})`,
    ),
    check(
      'cleanup_intents_claim_check',
      sql`
      ${t.version} >= 0 AND isfinite(${t.created_at})
      AND (${t.lease_until} IS NULL OR (isfinite(${t.lease_until}) AND ${t.version} > 0))
      AND (${t.completed_at} IS NULL OR (${t.lease_until} IS NULL
        AND isfinite(${t.completed_at}) AND ${t.completed_at} >= ${t.created_at}))`,
    ),
  ],
);

// A logical delete may remove the only record of an ambiguous legacy origin
// or playlist count. These rows survive deletion and never authorize cleanup.
export const video_deletion_reviews = pgTable(
  'video_deletion_reviews',
  {
    video_id: uuid('video_id').primaryKey(),
    user_id: text('user_id').notNull(),
    playlist_id: uuid('playlist_id'),
    bucket_id: text('bucket_id'),
    storage_key: text('storage_key'),
    master_m3u8_key: text('master_m3u8_key'),
    membership_unverified: boolean('membership_unverified').notNull(),
    storage_unverified: boolean('storage_unverified').notNull(),
    captured_at: timestamp('captured_at', { withTimezone: true })
      .default(sql`clock_timestamp()`)
      .notNull(),
  },
  (t) => [
    index('video_deletion_reviews_playlist_idx')
      .on(t.user_id, t.playlist_id)
      .where(sql`${t.membership_unverified}`),
    check(
      'video_deletion_reviews_reason_check',
      sql`(${t.membership_unverified} OR ${t.storage_unverified})
        AND (NOT ${t.membership_unverified} OR ${t.playlist_id} IS NOT NULL)`,
    ),
  ],
);

export type Video = typeof videos.$inferSelect;
export type InsertVideo = typeof videos.$inferInsert;
export type Playlist = typeof playlist.$inferSelect;
export type InsertPlaylist = typeof playlist.$inferInsert;
export type ApiKey = typeof api_key.$inferSelect;
export type InsertApiKey = typeof api_key.$inferInsert;
export type PlayerSettings = typeof player_settings.$inferSelect;
export type InsertPlayerSettings = typeof player_settings.$inferInsert;
export type VideoView = typeof video_views.$inferSelect;
export type InsertVideoView = typeof video_views.$inferInsert;
