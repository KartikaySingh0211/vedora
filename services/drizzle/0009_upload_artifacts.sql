CREATE TABLE "artifact_generations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"video_id" uuid NOT NULL,
	"attempt" integer NOT NULL,
	"backend" text NOT NULL,
	"bucket" text NOT NULL,
	"state" text DEFAULT 'staged' NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "artifact_generations_identity_check" CHECK (
      "artifact_generations"."attempt" > 0 AND "artifact_generations"."backend" IN ('local','r2')
      AND "artifact_generations"."bucket" ~ '[^[:space:]]' AND isfinite("artifact_generations"."created_at")
      AND "artifact_generations"."state" IN ('staged','published','retired'))
);
--> statement-breakpoint
CREATE TABLE "artifact_objects" (
	"generation_id" uuid NOT NULL,
	"relative_path" text NOT NULL,
	"size" bigint NOT NULL,
	"sha256" text NOT NULL,
	CONSTRAINT "artifact_objects_generation_id_relative_path_pk" PRIMARY KEY("generation_id","relative_path"),
	CONSTRAINT "artifact_objects_inventory_check" CHECK (
      "artifact_objects"."size" > 0 AND "artifact_objects"."sha256" ~ '^[0-9a-f]{64}$'
      AND "artifact_objects"."relative_path" ~ '^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*(/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*)*$')
);
--> statement-breakpoint
CREATE TABLE "cleanup_intents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"video_id" uuid NOT NULL,
	"backend" text NOT NULL,
	"bucket" text NOT NULL,
	"object_key" text NOT NULL,
	"version" integer DEFAULT 0 NOT NULL,
	"lease_until" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"due_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "cleanup_intents_identity_check" CHECK (
      "cleanup_intents"."backend" IN ('local','r2') AND "cleanup_intents"."bucket" ~ '[^[:space:]]'
      AND "cleanup_intents"."object_key" ~ '[^[:space:]]' AND isfinite("cleanup_intents"."due_at")),
	CONSTRAINT "cleanup_intents_claim_check" CHECK (
      "cleanup_intents"."version" >= 0 AND isfinite("cleanup_intents"."created_at")
      AND ("cleanup_intents"."lease_until" IS NULL OR (isfinite("cleanup_intents"."lease_until") AND "cleanup_intents"."version" > 0))
      AND ("cleanup_intents"."completed_at" IS NULL OR ("cleanup_intents"."lease_until" IS NULL
        AND isfinite("cleanup_intents"."completed_at") AND "cleanup_intents"."completed_at" >= "cleanup_intents"."created_at")))
);
--> statement-breakpoint
CREATE TABLE "playlist_memberships" (
	"video_id" uuid PRIMARY KEY NOT NULL,
	"playlist_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "upload_sessions" (
	"video_id" uuid PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"key_digest" text,
	"fingerprint" text NOT NULL,
	"backend" text NOT NULL,
	"bucket" text NOT NULL,
	"object_key" text NOT NULL,
	"expected_size" bigint NOT NULL,
	"provider_upload_id" text,
	"version" integer DEFAULT 0 NOT NULL,
	"lease_until" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"closed_at" timestamp with time zone,
	CONSTRAINT "upload_sessions_identity_check" CHECK (
      "upload_sessions"."user_id" ~ '[^[:space:]]' AND "upload_sessions"."fingerprint" ~ '^[0-9a-f]{64}$'
      AND ("upload_sessions"."key_digest" IS NULL OR "upload_sessions"."key_digest" ~ '^[0-9a-f]{64}$')
      AND "upload_sessions"."expected_size" > 0 AND "upload_sessions"."backend" IN ('local','r2')
      AND "upload_sessions"."bucket" ~ '[^[:space:]]' AND "upload_sessions"."object_key" ~ '[^[:space:]]'
      AND ("upload_sessions"."provider_upload_id" IS NULL OR "upload_sessions"."provider_upload_id" ~ '[^[:space:]]')),
	CONSTRAINT "upload_sessions_claim_check" CHECK (
      "upload_sessions"."version" >= 0 AND isfinite("upload_sessions"."created_at")
      AND ("upload_sessions"."lease_until" IS NULL OR (isfinite("upload_sessions"."lease_until") AND "upload_sessions"."version" > 0))
      AND ("upload_sessions"."closed_at" IS NULL OR ("upload_sessions"."lease_until" IS NULL
        AND isfinite("upload_sessions"."closed_at") AND "upload_sessions"."closed_at" >= "upload_sessions"."created_at")))
);
--> statement-breakpoint
ALTER TABLE "artifact_objects" ADD CONSTRAINT "artifact_objects_generation_id_artifact_generations_id_fk" FOREIGN KEY ("generation_id") REFERENCES "public"."artifact_generations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "playlist_memberships" ADD CONSTRAINT "playlist_memberships_video_id_videos_id_fk" FOREIGN KEY ("video_id") REFERENCES "public"."videos"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "playlist_memberships" ADD CONSTRAINT "playlist_memberships_playlist_id_playlist_id_fk" FOREIGN KEY ("playlist_id") REFERENCES "public"."playlist"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "artifact_generations_video_idx" ON "artifact_generations" USING btree ("video_id","attempt");--> statement-breakpoint
CREATE UNIQUE INDEX "artifact_generations_published_idx" ON "artifact_generations" USING btree ("video_id") WHERE "artifact_generations"."state" = 'published';--> statement-breakpoint
CREATE INDEX "cleanup_intents_video_idx" ON "cleanup_intents" USING btree ("video_id");--> statement-breakpoint
CREATE UNIQUE INDEX "cleanup_intents_object_idx" ON "cleanup_intents" USING btree ("backend","bucket","object_key") WHERE "cleanup_intents"."completed_at" IS NULL;--> statement-breakpoint
CREATE INDEX "cleanup_intents_due_idx" ON "cleanup_intents" USING btree ("due_at","id") WHERE "cleanup_intents"."completed_at" IS NULL;--> statement-breakpoint
CREATE INDEX "playlist_memberships_playlist_idx" ON "playlist_memberships" USING btree ("playlist_id");--> statement-breakpoint
CREATE UNIQUE INDEX "upload_sessions_owner_key_idx" ON "upload_sessions" USING btree ("user_id","key_digest") WHERE "upload_sessions"."key_digest" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "upload_sessions_object_idx" ON "upload_sessions" USING btree ("backend","bucket","object_key");--> statement-breakpoint
CREATE INDEX "upload_sessions_claim_idx" ON "upload_sessions" USING btree ("lease_until","video_id") WHERE "upload_sessions"."closed_at" IS NULL;