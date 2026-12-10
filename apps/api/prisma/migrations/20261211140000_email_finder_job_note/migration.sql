-- Why a finder job stopped by itself. The write-back to the sheet cancels the
-- job when the Google account it runs under can no longer open the destination
-- spreadsheet (the token was revoked, the file was unshared, the account was
-- disconnected), and this is where the reason is kept so the Dial page can say
-- it instead of the job silently sitting in the queue.
ALTER TABLE "email_finder_jobs" ADD COLUMN "note" TEXT;
