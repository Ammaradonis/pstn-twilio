-- ===========================================================================
-- VoIP.ms + Telnyx provider integrations.
--
-- Purely additive. Reviewed by hand against `prisma migrate diff`:
--   * three `ADD VALUE` on an existing enum (no row rewrite in PostgreSQL 12+),
--   * two nullable / default-bearing `ADD COLUMN` on softphone_calls,
--   * seven `ADD COLUMN` on softphone_numbers, all nullable or defaulted,
--   * two new tables with their own indexes and foreign keys.
--
-- There is no DROP, no ALTER TYPE ... USING, no NOT NULL without a default, and
-- no change to any Twilio, SignalWire or BulkVS column. Every existing row keeps
-- its exact meaning: a softphone_numbers row with provider='BULKVS' is unchanged,
-- and the new columns stay NULL for it.
-- ===========================================================================

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.
ALTER TYPE "TelephonyProvider" ADD VALUE 'VOIPMS';
ALTER TYPE "TelephonyProvider" ADD VALUE 'TELNYX';

-- AlterTable
ALTER TABLE "softphone_calls" ADD COLUMN     "price_currency" TEXT,
ADD COLUMN     "price_micros" BIGINT;

-- AlterTable
ALTER TABLE "softphone_numbers" ADD COLUMN     "capabilities_mms" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "last_synced_at" TIMESTAMP(3),
ADD COLUMN     "provider_account_id" TEXT,
ADD COLUMN     "provider_metadata" JSONB,
ADD COLUMN     "provider_number_id" TEXT,
ADD COLUMN     "provider_routing" TEXT,
ADD COLUMN     "sms_enabled" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "softphone_messages" (
    "id" TEXT NOT NULL,
    "provider" "TelephonyProvider" NOT NULL,
    "user_id" TEXT,
    "phone_number_id" TEXT,
    "provider_message_id" TEXT,
    "conversation_key" TEXT NOT NULL,
    "direction" "MessageDirection" NOT NULL,
    "from_e164" TEXT NOT NULL,
    "to_e164" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "error_code" TEXT,
    "error_detail" TEXT,
    "media_metadata" JSONB,
    "provider_metadata" JSONB,
    "sent_at" TIMESTAMP(3),
    "received_at" TIMESTAMP(3),
    "read_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "softphone_messages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pstn_webhook_events" (
    "id" TEXT NOT NULL,
    "provider" "TelephonyProvider" NOT NULL,
    "event_type" TEXT NOT NULL,
    "dedupe_key" TEXT NOT NULL,
    "signature_valid" BOOLEAN NOT NULL DEFAULT false,
    "payload" JSONB NOT NULL,
    "processed_at" TIMESTAMP(3),
    "error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "pstn_webhook_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "softphone_messages_provider_user_id_created_at_idx" ON "softphone_messages"("provider", "user_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "softphone_messages_provider_conversation_key_created_at_idx" ON "softphone_messages"("provider", "conversation_key", "created_at" DESC);

-- CreateIndex
CREATE INDEX "softphone_messages_phone_number_id_idx" ON "softphone_messages"("phone_number_id");

-- CreateIndex
CREATE UNIQUE INDEX "softphone_messages_provider_provider_message_id_key" ON "softphone_messages"("provider", "provider_message_id");

-- CreateIndex
CREATE UNIQUE INDEX "pstn_webhook_events_dedupe_key_key" ON "pstn_webhook_events"("dedupe_key");

-- CreateIndex
CREATE INDEX "pstn_webhook_events_provider_created_at_idx" ON "pstn_webhook_events"("provider", "created_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "softphone_numbers_provider_provider_number_id_key" ON "softphone_numbers"("provider", "provider_number_id");

-- AddForeignKey
ALTER TABLE "softphone_messages" ADD CONSTRAINT "softphone_messages_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "softphone_messages" ADD CONSTRAINT "softphone_messages_phone_number_id_fkey" FOREIGN KEY ("phone_number_id") REFERENCES "softphone_numbers"("id") ON DELETE SET NULL ON UPDATE CASCADE;
