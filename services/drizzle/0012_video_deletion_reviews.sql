CREATE TABLE "video_deletion_reviews" (
	"video_id" uuid PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"playlist_id" uuid,
	"bucket_id" text,
	"storage_key" text,
	"master_m3u8_key" text,
	"membership_unverified" boolean NOT NULL,
	"storage_unverified" boolean NOT NULL,
	"captured_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "video_deletion_reviews_reason_check" CHECK (("video_deletion_reviews"."membership_unverified" OR "video_deletion_reviews"."storage_unverified")
        AND (NOT "video_deletion_reviews"."membership_unverified" OR "video_deletion_reviews"."playlist_id" IS NOT NULL))
);
--> statement-breakpoint
CREATE INDEX "video_deletion_reviews_playlist_idx" ON "video_deletion_reviews" USING btree ("user_id","playlist_id") WHERE "video_deletion_reviews"."membership_unverified";