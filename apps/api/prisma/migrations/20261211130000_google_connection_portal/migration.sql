-- Two Google accounts, one per portal: the martial-arts workbooks ("default")
-- and the /magenta job portal ("magenta"). Until now there was one row per user,
-- so connecting the second account overwrote the first one's refresh token and
-- every job pointed at the other account's workbook started failing with
-- "The caller does not have permission".
ALTER TABLE "google_sheets_connections" ADD COLUMN "portal" TEXT NOT NULL DEFAULT 'default';

-- The old one-per-user rule.
DROP INDEX "google_sheets_connections_user_id_key";

-- One per user per portal.
CREATE UNIQUE INDEX "google_sheets_connections_user_id_portal_key"
  ON "google_sheets_connections"("user_id", "portal");

-- The single row that existed before this migration belongs to the portal of the
-- account whose token it holds. Mirrors GOOGLE_MAGENTA_ACCOUNT_EMAIL: the job
-- portal's account is aalkheder94@gmail.com. Any other row — the martial-arts
-- account ammar.webalchemist@gmail.com — keeps the column's 'default'.
UPDATE "google_sheets_connections"
  SET "portal" = 'magenta'
  WHERE lower("google_email") = 'aalkheder94@gmail.com';
