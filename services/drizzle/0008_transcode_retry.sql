CREATE TABLE "transcode_dead_letters" (
	"video_id" uuid NOT NULL,
	"attempt" integer NOT NULL,
	"cycle_attempt" integer NOT NULL,
	"origin" text NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"resolved_at" timestamp with time zone,
	"replacement_attempt" integer,
	CONSTRAINT "transcode_dead_letters_video_id_attempt_pk" PRIMARY KEY("video_id","attempt"),
	CONSTRAINT "transcode_dead_letters_cycle_check" CHECK ("transcode_dead_letters"."cycle_attempt" BETWEEN 1 AND 3 AND "transcode_dead_letters"."attempt" >= "transcode_dead_letters"."cycle_attempt"),
	CONSTRAINT "transcode_dead_letters_origin_check" CHECK ("transcode_dead_letters"."origin" IN ('worker', 'callback', 'sweeper')),
	CONSTRAINT "transcode_dead_letters_reason_check" CHECK ("transcode_dead_letters"."reason" IN ('timeout', 'reset', 'throttled', 'provider_unavailable', 'source_missing', 'configuration', 'unknown', 'invalid_media', 'unsupported', 'callback', 'lease_expired')),
	CONSTRAINT "transcode_dead_letters_resolution_check" CHECK (isfinite("transcode_dead_letters"."created_at") AND (
        ("transcode_dead_letters"."resolved_at" IS NULL AND "transcode_dead_letters"."replacement_attempt" IS NULL)
        OR ("transcode_dead_letters"."resolved_at" IS NOT NULL AND isfinite("transcode_dead_letters"."resolved_at")
          AND "transcode_dead_letters"."resolved_at" >= "transcode_dead_letters"."created_at"
          AND "transcode_dead_letters"."replacement_attempt" IS NOT NULL
          AND "transcode_dead_letters"."replacement_attempt" = "transcode_dead_letters"."attempt"::bigint + 1)
      ))
);
--> statement-breakpoint
CREATE TABLE "transcode_quarantine" (
	"digest" text NOT NULL,
	"source" text NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "transcode_quarantine_digest_source_reason_pk" PRIMARY KEY("digest","source","reason"),
	CONSTRAINT "transcode_quarantine_digest_check" CHECK ("transcode_quarantine"."digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "transcode_quarantine_source_check" CHECK ("transcode_quarantine"."source" IN ('queue', 'processing')),
	CONSTRAINT "transcode_quarantine_reason_check" CHECK ("transcode_quarantine"."reason" = 'malformed'),
	CONSTRAINT "transcode_quarantine_time_check" CHECK (isfinite("transcode_quarantine"."created_at"))
);
--> statement-breakpoint
ALTER TABLE "videos" ADD COLUMN "retry_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "transcode_dead_letters" ADD CONSTRAINT "transcode_dead_letters_video_id_videos_id_fk" FOREIGN KEY ("video_id") REFERENCES "public"."videos"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "transcode_dead_letters_open_idx" ON "transcode_dead_letters" USING btree ("created_at","video_id","attempt") WHERE "transcode_dead_letters"."resolved_at" IS NULL;--> statement-breakpoint
CREATE INDEX "transcode_dead_letters_retention_idx" ON "transcode_dead_letters" USING btree ("resolved_at","video_id","attempt") WHERE "transcode_dead_letters"."resolved_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "transcode_quarantine_retention_idx" ON "transcode_quarantine" USING btree ("created_at","digest","source","reason");--> statement-breakpoint
CREATE INDEX "videos_retry_due_idx" ON "videos" USING btree ("retry_at","id") WHERE "videos"."retry_at" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "videos" ADD CONSTRAINT "videos_retry_at_check" CHECK ("videos"."retry_at" IS NULL OR (
        isfinite("videos"."retry_at") AND "videos"."status" = 'uploaded'
        AND "videos"."enqueue_state" = 'pending' AND "videos"."cycle_attempt" >= 2
        AND "videos"."active_job_id" IS NULL AND "videos"."heartbeat_lease" IS NULL
        AND "videos"."enqueued_at" IS NULL
      ));