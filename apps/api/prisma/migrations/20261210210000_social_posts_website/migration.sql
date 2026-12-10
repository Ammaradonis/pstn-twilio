-- The school's website on a social_posts row: where the worker finds the
-- Instagram a Facebook-only row lacks. (Added after 20261210200000_social_posts
-- had already been applied.)
ALTER TABLE "social_posts" ADD COLUMN IF NOT EXISTS "website" TEXT;
