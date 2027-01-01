ALTER TABLE "upload_sessions" ADD COLUMN "completion_digest" text;--> statement-breakpoint
ALTER TABLE "upload_sessions" ADD COLUMN "legacy" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "upload_sessions" ADD CONSTRAINT "upload_sessions_completion_check" CHECK ("upload_sessions"."completion_digest" IS NULL OR (
        "upload_sessions"."completion_digest" ~ '^[0-9a-f]{64}$' AND "upload_sessions"."provider_upload_id" IS NOT NULL
      ));