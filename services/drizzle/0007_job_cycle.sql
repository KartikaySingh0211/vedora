-- Drain legacy writers and callbacks before applying this migration.
ALTER TABLE "videos" ADD COLUMN "cycle_attempt" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
-- Legacy identity also counted attempts. Do not clamp anomalous counters:
-- videos_job_cycle_check must reject the migration for operator review.
UPDATE "videos" SET "cycle_attempt" = "attempt" WHERE "attempt" <> 0;--> statement-breakpoint
ALTER TABLE "videos" ADD CONSTRAINT "videos_job_cycle_check" CHECK (("videos"."attempt" = 0 AND "videos"."cycle_attempt" = 0 AND "videos"."status" IN ('uploading', 'uploaded') AND "videos"."enqueue_state" = 'pending') OR ("videos"."cycle_attempt" BETWEEN 1 AND 3 AND "videos"."attempt" >= "videos"."cycle_attempt" AND "videos"."status" <> 'uploading'));
