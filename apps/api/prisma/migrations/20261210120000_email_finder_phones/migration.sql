-- Phone Hunter (mode PHONE): the numbers a school publishes beyond the one
-- Google's Business Profile gave the sheet. They are written into the tab's
-- morePhoneNumbers column, comma-separated in E.164, at most 10 per cell.
--
-- Kept next to `email` because the two hunts share one queue and one worker;
-- a phone row's own result is just held in a different column.
ALTER TABLE "email_finder_rows" ADD COLUMN     "phones" VARCHAR(2000);
