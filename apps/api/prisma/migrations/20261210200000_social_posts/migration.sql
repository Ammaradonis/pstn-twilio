-- One of the school's own social media posts, told as a short story in one
-- email of every sequence (apps/api/src/sheets/social-post.ts). Read on the
-- Galaxy A20e by the email-finder worker; one row per profile.
CREATE TABLE "social_posts" (
    "id" TEXT NOT NULL,
    "lookup_key" TEXT NOT NULL,
    "platform" TEXT NOT NULL,
    "school_title" TEXT,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "post" JSONB,
    "reason" TEXT,
    "queued_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "need_by" TIMESTAMP(3),
    "lease_until" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "checked_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "social_posts_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "social_posts_lookup_key_key" ON "social_posts"("lookup_key");
CREATE INDEX "social_posts_queue_idx" ON "social_posts"("status", "need_by");

-- Which email of a sequence told the post; null until one has.
ALTER TABLE "sheets_push_logs" ADD COLUMN "social_post_step" INTEGER;
ALTER TABLE "meta_ad_outreach" ADD COLUMN "social_post_step" INTEGER;
