-- Outreach email: a Gmail recipient budget and hard-bounce suppression.
--
-- email_send_logs: one row per Gmail message the follow-up and Meta-ad
-- sequences sent; the rolling 24-hour sum of "recipients" keeps a day's sends
-- under Google's own sending limit.
CREATE TABLE "email_send_logs" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "ref_id" TEXT,
    "step" INTEGER,
    "to_address" TEXT NOT NULL,
    "bcc" TEXT,
    "recipients" INTEGER NOT NULL,
    "gmail_message_id" TEXT,
    "sent_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "email_send_logs_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "email_send_logs_user_id_sent_at_idx" ON "email_send_logs"("user_id", "sent_at");

ALTER TABLE "email_send_logs" ADD CONSTRAINT "email_send_logs_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- email_suppressions: addresses that hard-bounced, read from the delivery
-- failure notices in the connected Gmail inbox. Never emailed again.
CREATE TABLE "email_suppressions" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "reason" TEXT,
    "status_code" TEXT,
    "source" TEXT NOT NULL DEFAULT 'bounce',
    "gmail_message_id" TEXT,
    "bounced_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "email_suppressions_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "email_suppressions_user_id_address_key" ON "email_suppressions"("user_id", "address");

ALTER TABLE "email_suppressions" ADD CONSTRAINT "email_suppressions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
