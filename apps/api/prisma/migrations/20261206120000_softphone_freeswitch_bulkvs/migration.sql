warn The configuration property `package.json#prisma` is deprecated and will be removed in Prisma 7. Please migrate to a Prisma config file (e.g., `prisma.config.ts`).
For more information, see: https://pris.ly/prisma-config

-- CreateEnum
CREATE TYPE "TelephonyProvider" AS ENUM ('TWILIO', 'FREESWITCH', 'BULKVS');

-- CreateEnum
CREATE TYPE "SoftphoneCallDirection" AS ENUM ('INBOUND', 'OUTBOUND');

-- CreateEnum
CREATE TYPE "SoftphoneCallStatus" AS ENUM ('INITIATED', 'RINGING', 'ANSWERED', 'HELD', 'COMPLETED', 'BUSY', 'FAILED', 'NO_ANSWER', 'CANCELED');

-- CreateEnum
CREATE TYPE "SoftphoneLegRole" AS ENUM ('A', 'B');

-- CreateEnum
CREATE TYPE "SoftphoneRecordingStatus" AS ENUM ('IN_PROGRESS', 'COMPLETED', 'ABSENT', 'FAILED');

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "softphone_access" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "softphone_settings" (
    "user_id" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "provider" "TelephonyProvider" NOT NULL DEFAULT 'BULKVS',
    "ring_seconds" INTEGER NOT NULL DEFAULT 25,
    "do_not_disturb" BOOLEAN NOT NULL DEFAULT false,
    "do_not_disturb_until" TIMESTAMP(3),
    "voicemail_enabled" BOOLEAN NOT NULL DEFAULT true,
    "voicemail_max_seconds" INTEGER NOT NULL DEFAULT 120,
    "max_concurrent_calls" INTEGER NOT NULL DEFAULT 2,
    "max_call_minutes" INTEGER NOT NULL DEFAULT 60,
    "max_daily_minutes" INTEGER NOT NULL DEFAULT 300,
    "device_limit" INTEGER NOT NULL DEFAULT 8,
    "recording_enabled" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "softphone_settings_pkey" PRIMARY KEY ("user_id")
);

-- CreateTable
CREATE TABLE "softphone_devices" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "platform" TEXT,
    "user_agent" TEXT,
    "link_state" TEXT,
    "last_seen_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_registered_at" TIMESTAMP(3),
    "revoked_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "softphone_devices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "softphone_credentials" (
    "id" TEXT NOT NULL,
    "device_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "username" TEXT NOT NULL,
    "a1_hash" TEXT NOT NULL,
    "realm" TEXT NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "revoked_at" TIMESTAMP(3),
    "rotated_from_id" TEXT,
    "last_used_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "softphone_credentials_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "softphone_numbers" (
    "id" TEXT NOT NULL,
    "provider" "TelephonyProvider" NOT NULL DEFAULT 'BULKVS',
    "user_id" TEXT,
    "phone_number_e164" TEXT NOT NULL,
    "friendly_name" TEXT,
    "country_code" TEXT,
    "capabilities_voice" BOOLEAN NOT NULL DEFAULT true,
    "capabilities_sms" BOOLEAN NOT NULL DEFAULT false,
    "carrier_trunk_group" TEXT,
    "e911_enabled" BOOLEAN NOT NULL DEFAULT false,
    "e911_record_id" TEXT,
    "e911_registered_at" TIMESTAMP(3),
    "stir_shaken_enabled" BOOLEAN NOT NULL DEFAULT false,
    "recording_policy" TEXT NOT NULL DEFAULT 'off',
    "inbound_enabled" BOOLEAN NOT NULL DEFAULT true,
    "outbound_enabled" BOOLEAN NOT NULL DEFAULT true,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "softphone_numbers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "softphone_calls" (
    "id" TEXT NOT NULL,
    "provider" "TelephonyProvider" NOT NULL DEFAULT 'FREESWITCH',
    "provider_call_id" TEXT NOT NULL,
    "provider_bridge_leg_id" TEXT,
    "user_id" TEXT,
    "phone_number_id" TEXT,
    "direction" "SoftphoneCallDirection" NOT NULL,
    "status" "SoftphoneCallStatus" NOT NULL DEFAULT 'INITIATED',
    "status_rank" INTEGER NOT NULL DEFAULT 1,
    "from_e164" TEXT NOT NULL,
    "to_e164" TEXT NOT NULL,
    "destination_e164" TEXT,
    "selected_caller_id" TEXT,
    "device_id" TEXT,
    "answering_device_id" TEXT,
    "handled_by" TEXT,
    "hangup_cause" TEXT,
    "sip_response_code" INTEGER,
    "error_code" TEXT,
    "error_detail" TEXT,
    "duration_seconds" INTEGER,
    "billable_seconds" INTEGER,
    "recording_policy" TEXT,
    "started_at" TIMESTAMP(3),
    "ringing_at" TIMESTAMP(3),
    "answered_at" TIMESTAMP(3),
    "ended_at" TIMESTAMP(3),
    "raw_payload" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "softphone_calls_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "softphone_call_legs" (
    "id" TEXT NOT NULL,
    "call_id" TEXT NOT NULL,
    "provider_leg_id" TEXT NOT NULL,
    "role" "SoftphoneLegRole" NOT NULL,
    "device_id" TEXT,
    "status" TEXT NOT NULL DEFAULT 'INITIATED',
    "hangup_cause" TEXT,
    "sip_response_code" INTEGER,
    "started_at" TIMESTAMP(3),
    "answered_at" TIMESTAMP(3),
    "ended_at" TIMESTAMP(3),
    "duration_seconds" INTEGER,
    "raw_payload" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "softphone_call_legs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "softphone_call_events" (
    "id" TEXT NOT NULL,
    "provider" "TelephonyProvider" NOT NULL DEFAULT 'FREESWITCH',
    "event_type" TEXT NOT NULL,
    "provider_call_id" TEXT,
    "dedupe_key" TEXT NOT NULL,
    "occurred_at" TIMESTAMP(3),
    "received_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "applied" BOOLEAN NOT NULL DEFAULT false,
    "ignored_reason" TEXT,
    "payload" JSONB NOT NULL,

    CONSTRAINT "softphone_call_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "softphone_call_intents" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "device_id" TEXT NOT NULL,
    "phone_number_id" TEXT NOT NULL,
    "destination_e164" TEXT NOT NULL,
    "caller_id_e164" TEXT NOT NULL,
    "destination_class" TEXT NOT NULL,
    "record_call" BOOLEAN NOT NULL DEFAULT false,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "consumed_at" TIMESTAMP(3),
    "consumed_by_call_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "softphone_call_intents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "softphone_recordings" (
    "id" TEXT NOT NULL,
    "provider" "TelephonyProvider" NOT NULL DEFAULT 'FREESWITCH',
    "provider_recording_id" TEXT NOT NULL,
    "call_id" TEXT,
    "user_id" TEXT,
    "kind" TEXT NOT NULL DEFAULT 'call',
    "status" "SoftphoneRecordingStatus" NOT NULL DEFAULT 'IN_PROGRESS',
    "channels" INTEGER NOT NULL DEFAULT 2,
    "duration_seconds" INTEGER,
    "content_type" TEXT,
    "size_bytes" INTEGER,
    "storage_key" TEXT,
    "sha256" TEXT,
    "stored_at" TIMESTAMP(3),
    "spool_path" TEXT,
    "upload_attempts" INTEGER NOT NULL DEFAULT 0,
    "upload_error" TEXT,
    "heard_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "softphone_recordings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "softphone_voicemails" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "call_id" TEXT,
    "recording_id" TEXT,
    "from_e164" TEXT NOT NULL,
    "to_e164" TEXT NOT NULL,
    "duration_seconds" INTEGER NOT NULL DEFAULT 0,
    "heard_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "softphone_voicemails_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "softphone_cdr_reconciliations" (
    "id" TEXT NOT NULL,
    "provider" "TelephonyProvider" NOT NULL DEFAULT 'BULKVS',
    "provider_call_id" TEXT NOT NULL,
    "call_id" TEXT,
    "internal_billable_seconds" INTEGER,
    "carrier_duration_seconds" INTEGER,
    "carrier_amount" DECIMAL(12,5),
    "carrier_currency" TEXT,
    "delta_seconds" INTEGER,
    "status" TEXT NOT NULL,
    "carrier_payload" JSONB,
    "observed_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "softphone_cdr_reconciliations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "softphone_bridge_commands" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "provider_call_id" TEXT,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "claimed_at" TIMESTAMP(3),
    "completed_at" TIMESTAMP(3),
    "result" JSONB,
    "error" TEXT,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "softphone_bridge_commands_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "softphone_devices_user_id_idx" ON "softphone_devices"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "softphone_credentials_username_key" ON "softphone_credentials"("username");

-- CreateIndex
CREATE INDEX "softphone_credentials_device_id_expires_at_idx" ON "softphone_credentials"("device_id", "expires_at");

-- CreateIndex
CREATE INDEX "softphone_credentials_user_id_idx" ON "softphone_credentials"("user_id");

-- CreateIndex
CREATE INDEX "softphone_credentials_expires_at_idx" ON "softphone_credentials"("expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "softphone_numbers_phone_number_e164_key" ON "softphone_numbers"("phone_number_e164");

-- CreateIndex
CREATE INDEX "softphone_numbers_user_id_idx" ON "softphone_numbers"("user_id");

-- CreateIndex
CREATE INDEX "softphone_numbers_provider_active_idx" ON "softphone_numbers"("provider", "active");

-- CreateIndex
CREATE INDEX "softphone_calls_user_id_created_at_idx" ON "softphone_calls"("user_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "softphone_calls_phone_number_id_created_at_idx" ON "softphone_calls"("phone_number_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "softphone_calls_status_updated_at_idx" ON "softphone_calls"("status", "updated_at");

-- CreateIndex
CREATE INDEX "softphone_calls_provider_call_id_idx" ON "softphone_calls"("provider_call_id");

-- CreateIndex
CREATE UNIQUE INDEX "softphone_calls_provider_provider_call_id_key" ON "softphone_calls"("provider", "provider_call_id");

-- CreateIndex
CREATE INDEX "softphone_call_legs_call_id_idx" ON "softphone_call_legs"("call_id");

-- CreateIndex
CREATE UNIQUE INDEX "softphone_call_legs_call_id_provider_leg_id_key" ON "softphone_call_legs"("call_id", "provider_leg_id");

-- CreateIndex
CREATE UNIQUE INDEX "softphone_call_events_dedupe_key_key" ON "softphone_call_events"("dedupe_key");

-- CreateIndex
CREATE INDEX "softphone_call_events_provider_call_id_received_at_idx" ON "softphone_call_events"("provider_call_id", "received_at");

-- CreateIndex
CREATE INDEX "softphone_call_events_event_type_received_at_idx" ON "softphone_call_events"("event_type", "received_at" DESC);

-- CreateIndex
CREATE INDEX "softphone_call_intents_device_id_expires_at_idx" ON "softphone_call_intents"("device_id", "expires_at");

-- CreateIndex
CREATE INDEX "softphone_call_intents_expires_at_idx" ON "softphone_call_intents"("expires_at");

-- CreateIndex
CREATE INDEX "softphone_call_intents_consumed_by_call_id_idx" ON "softphone_call_intents"("consumed_by_call_id");

-- CreateIndex
CREATE INDEX "softphone_call_intents_user_id_created_at_idx" ON "softphone_call_intents"("user_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "softphone_recordings_call_id_idx" ON "softphone_recordings"("call_id");

-- CreateIndex
CREATE INDEX "softphone_recordings_user_id_created_at_idx" ON "softphone_recordings"("user_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "softphone_recordings_status_stored_at_idx" ON "softphone_recordings"("status", "stored_at");

-- CreateIndex
CREATE UNIQUE INDEX "softphone_recordings_provider_provider_recording_id_key" ON "softphone_recordings"("provider", "provider_recording_id");

-- CreateIndex
CREATE UNIQUE INDEX "softphone_voicemails_recording_id_key" ON "softphone_voicemails"("recording_id");

-- CreateIndex
CREATE INDEX "softphone_voicemails_user_id_created_at_idx" ON "softphone_voicemails"("user_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "softphone_voicemails_user_id_heard_at_idx" ON "softphone_voicemails"("user_id", "heard_at");

-- CreateIndex
CREATE INDEX "softphone_cdr_reconciliations_status_observed_at_idx" ON "softphone_cdr_reconciliations"("status", "observed_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "softphone_cdr_reconciliations_provider_provider_call_id_key" ON "softphone_cdr_reconciliations"("provider", "provider_call_id");

-- CreateIndex
CREATE INDEX "softphone_bridge_commands_status_created_at_idx" ON "softphone_bridge_commands"("status", "created_at");

-- CreateIndex
CREATE INDEX "softphone_bridge_commands_provider_call_id_idx" ON "softphone_bridge_commands"("provider_call_id");

-- CreateIndex
CREATE INDEX "softphone_bridge_commands_expires_at_idx" ON "softphone_bridge_commands"("expires_at");

-- AddForeignKey
ALTER TABLE "softphone_settings" ADD CONSTRAINT "softphone_settings_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "softphone_devices" ADD CONSTRAINT "softphone_devices_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "softphone_credentials" ADD CONSTRAINT "softphone_credentials_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "softphone_devices"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "softphone_numbers" ADD CONSTRAINT "softphone_numbers_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "softphone_calls" ADD CONSTRAINT "softphone_calls_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "softphone_calls" ADD CONSTRAINT "softphone_calls_phone_number_id_fkey" FOREIGN KEY ("phone_number_id") REFERENCES "softphone_numbers"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "softphone_call_legs" ADD CONSTRAINT "softphone_call_legs_call_id_fkey" FOREIGN KEY ("call_id") REFERENCES "softphone_calls"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "softphone_call_intents" ADD CONSTRAINT "softphone_call_intents_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "softphone_call_intents" ADD CONSTRAINT "softphone_call_intents_phone_number_id_fkey" FOREIGN KEY ("phone_number_id") REFERENCES "softphone_numbers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "softphone_recordings" ADD CONSTRAINT "softphone_recordings_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "softphone_recordings" ADD CONSTRAINT "softphone_recordings_call_id_fkey" FOREIGN KEY ("call_id") REFERENCES "softphone_calls"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "softphone_voicemails" ADD CONSTRAINT "softphone_voicemails_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "softphone_voicemails" ADD CONSTRAINT "softphone_voicemails_call_id_fkey" FOREIGN KEY ("call_id") REFERENCES "softphone_calls"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "softphone_voicemails" ADD CONSTRAINT "softphone_voicemails_recording_id_fkey" FOREIGN KEY ("recording_id") REFERENCES "softphone_recordings"("id") ON DELETE SET NULL ON UPDATE CASCADE;

