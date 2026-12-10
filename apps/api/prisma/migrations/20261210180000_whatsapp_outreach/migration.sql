-- WhatsApp outreach on the A20e: the dashboard's limits, one rolling run per
-- tab, one thread per (sheet row, phone number) and a row per DM the phone took.
--
-- Everything is additive: nothing existing changes shape, and a user with no
-- WhatsApp settings row simply gets the defaults from the API.

CREATE TABLE "whatsapp_settings" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "daily_limit" INTEGER NOT NULL DEFAULT 30,
    "hourly_limit" INTEGER NOT NULL DEFAULT 6,
    "gap_seconds" INTEGER NOT NULL DEFAULT 90,
    "window_start" INTEGER NOT NULL DEFAULT 9,
    "window_end" INTEGER NOT NULL DEFAULT 20,
    "time_zone" TEXT NOT NULL DEFAULT 'America/Chicago',
    "paused" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "whatsapp_settings_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "whatsapp_runs" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "spreadsheet_id" TEXT NOT NULL,
    "sheet_title" TEXT NOT NULL,
    "tags" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'RUNNING',
    "daily_limit" INTEGER NOT NULL,
    "hourly_limit" INTEGER NOT NULL,
    "gap_seconds" INTEGER NOT NULL,
    "window_start" INTEGER NOT NULL,
    "window_end" INTEGER NOT NULL,
    "time_zone" TEXT NOT NULL,
    "coverage" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "finished_at" TIMESTAMP(3),

    CONSTRAINT "whatsapp_runs_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "whatsapp_threads" (
    "id" TEXT NOT NULL,
    "run_id" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "row_index" INTEGER NOT NULL,
    "school" TEXT NOT NULL,
    "number_e164" TEXT NOT NULL,
    "link" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'primary',
    "tag" TEXT NOT NULL,
    "sequence_key" TEXT NOT NULL,
    "vars" JSONB,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "step" INTEGER NOT NULL DEFAULT 0,
    "next_at" TIMESTAMP(3),
    "sent_at" TIMESTAMP(3),
    "claimed_at" TIMESTAMP(3),
    "lease_token" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "notes" TEXT,
    "via" TEXT,
    "message" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "whatsapp_threads_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "whatsapp_sends" (
    "id" TEXT NOT NULL,
    "thread_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "step" INTEGER NOT NULL,
    "body" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "sent_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "whatsapp_sends_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "whatsapp_settings_user_id_key" ON "whatsapp_settings"("user_id");
CREATE UNIQUE INDEX "whatsapp_runs_user_id_spreadsheet_id_sheet_title_key" ON "whatsapp_runs"("user_id", "spreadsheet_id", "sheet_title");
CREATE UNIQUE INDEX "whatsapp_threads_run_id_fingerprint_number_e164_key" ON "whatsapp_threads"("run_id", "fingerprint", "number_e164");
CREATE INDEX "whatsapp_threads_run_id_status_next_at_idx" ON "whatsapp_threads"("run_id", "status", "next_at");
CREATE INDEX "whatsapp_sends_user_id_sent_at_idx" ON "whatsapp_sends"("user_id", "sent_at");
CREATE INDEX "whatsapp_sends_thread_id_step_idx" ON "whatsapp_sends"("thread_id", "step");

ALTER TABLE "whatsapp_settings" ADD CONSTRAINT "whatsapp_settings_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "whatsapp_runs" ADD CONSTRAINT "whatsapp_runs_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "whatsapp_threads" ADD CONSTRAINT "whatsapp_threads_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "whatsapp_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "whatsapp_sends" ADD CONSTRAINT "whatsapp_sends_thread_id_fkey" FOREIGN KEY ("thread_id") REFERENCES "whatsapp_threads"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "whatsapp_sends" ADD CONSTRAINT "whatsapp_sends_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
