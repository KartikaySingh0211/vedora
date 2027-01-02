ALTER TABLE "artifact_generations" ADD COLUMN "receipt_digest" text;--> statement-breakpoint
ALTER TABLE "videos" ADD COLUMN "expected_generation_id" uuid;--> statement-breakpoint
ALTER TABLE "videos" ADD COLUMN "legacy_callback_attempt" integer;
--> statement-breakpoint
-- Capture only work which was already callback-eligible at this cutover.
-- A new claim clears this marker, even on a same-attempt redelivery.
UPDATE "videos" v SET "legacy_callback_attempt" = v."attempt"
WHERE v."attempt" > 0 AND v."status" IN ('processing', 'ready')
  AND v."expected_generation_id" IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM "artifact_generations" g
    WHERE g."video_id" = v."id" AND g."attempt" = v."attempt"
  );
