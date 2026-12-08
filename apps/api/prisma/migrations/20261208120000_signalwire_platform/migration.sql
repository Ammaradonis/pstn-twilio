-- SignalWire platform (/signalwire/*): a third, independent calling stack.
--
-- PRESERVATION CONTRACT (checked by apps/api/src/signalwire/signalwire-preservation.test.ts):
--   * Every statement creates a NEW object whose name starts with "signalwire_" or
--     "Signalwire" (tables, indexes, enum types, constraints).
--   * No statement alters, drops, renames or references an existing Twilio or
--     FreeSWITCH + BulkVS table or type. There is no foreign key to "users".
--   * The only ALTER TABLE statements add constraints to tables created in this file.
--
-- Rollback (only if no SignalWire data needs keeping): drop the signalwire_* tables
-- and the four Signalwire* enum types; see docs/signalwire/08-ROLLBACK.md.

-- CreateEnum
CREATE TYPE "SignalwireCallStatus" AS ENUM ('CREATED', 'AUTHORIZED', 'INITIATED', 'RINGING', 'EARLY_MEDIA', 'IN_PROGRESS', 'ON_HOLD', 'COMPLETED', 'BUSY', 'FAILED', 'NO_ANSWER', 'CANCELED', 'REJECTED');

-- CreateEnum
CREATE TYPE "SignalwireCallDirection" AS ENUM ('OUTBOUND', 'INBOUND');

-- CreateEnum
CREATE TYPE "SignalwireCallerIdKind" AS ENUM ('PURCHASED', 'VERIFIED');

-- CreateEnum
CREATE TYPE "SignalwireRecordingStatus" AS ENUM ('PENDING', 'UPLOADING', 'STORED', 'FAILED', 'DELETED');

-- CreateTable
CREATE TABLE "signalwire_access" (
    "user_id" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "granted_by" TEXT,
    "note" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "signalwire_access_pkey" PRIMARY KEY ("user_id")
);

-- CreateTable
CREATE TABLE "signalwire_settings" (
    "user_id" TEXT NOT NULL,
    "do_not_disturb" BOOLEAN NOT NULL DEFAULT false,
    "ring_seconds" INTEGER NOT NULL DEFAULT 25,
    "default_caller_id_id" TEXT,
    "recording_enabled" BOOLEAN NOT NULL DEFAULT false,
    "voicemail_enabled" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "signalwire_settings_pkey" PRIMARY KEY ("user_id")
);

-- CreateTable
CREATE TABLE "signalwire_devices" (
    "id" TEXT NOT NULL,
    "provider" TEXT NOT NULL DEFAULT 'SIGNALWIRE',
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

    CONSTRAINT "signalwire_devices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "signalwire_sip_credentials" (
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

    CONSTRAINT "signalwire_sip_credentials_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "signalwire_caller_ids" (
    "id" TEXT NOT NULL,
    "provider" TEXT NOT NULL DEFAULT 'SIGNALWIRE',
    "user_id" TEXT,
    "e164" TEXT NOT NULL,
    "label" TEXT,
    "kind" "SignalwireCallerIdKind" NOT NULL,
    "provider_resource_id" TEXT,
    "gateway_name" TEXT,
    "verified_at" TIMESTAMP(3),
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "signalwire_caller_ids_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "signalwire_call_intents" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "device_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'pstn',
    "caller_id_id" TEXT,
    "caller_id_e164" TEXT,
    "destination_e164" TEXT,
    "record_call" BOOLEAN NOT NULL DEFAULT false,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "consumed_at" TIMESTAMP(3),
    "consumed_by_call_uuid" TEXT,
    "rejected_reason" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "signalwire_call_intents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "signalwire_calls" (
    "id" TEXT NOT NULL,
    "provider" TEXT NOT NULL DEFAULT 'SIGNALWIRE',
    "fs_call_uuid" TEXT NOT NULL,
    "fs_bridge_uuid" TEXT,
    "provider_call_id" TEXT,
    "intent_id" TEXT,
    "user_id" TEXT,
    "device_id" TEXT,
    "direction" "SignalwireCallDirection" NOT NULL,
    "status" "SignalwireCallStatus" NOT NULL DEFAULT 'CREATED',
    "status_rank" INTEGER NOT NULL DEFAULT 0,
    "status_source" TEXT NOT NULL DEFAULT 'API',
    "from_e164" TEXT,
    "to_e164" TEXT,
    "caller_id_e164" TEXT,
    "destination_e164" TEXT,
    "gateway_name" TEXT,
    "authorized_at" TIMESTAMP(3),
    "started_at" TIMESTAMP(3),
    "ringing_at" TIMESTAMP(3),
    "early_media_at" TIMESTAMP(3),
    "answered_at" TIMESTAMP(3),
    "ended_at" TIMESTAMP(3),
    "duration_seconds" INTEGER,
    "billable_seconds" INTEGER,
    "hangup_cause" TEXT,
    "sip_response_code" INTEGER,
    "sip_reason" TEXT,
    "sip_disposition" TEXT,
    "outcome_category" TEXT,
    "codec_browser" TEXT,
    "codec_carrier" TEXT,
    "transcoded" BOOLEAN,
    "recording_id" TEXT,
    "provider_cost" DECIMAL(12,5),
    "provider_currency" TEXT,
    "reconciliation_status" TEXT NOT NULL DEFAULT 'PENDING',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "signalwire_calls_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "signalwire_call_events" (
    "id" TEXT NOT NULL,
    "call_id" TEXT,
    "fs_call_uuid" TEXT,
    "source" TEXT NOT NULL,
    "event_type" TEXT NOT NULL,
    "dedupe_key" TEXT NOT NULL,
    "occurred_at" TIMESTAMP(3),
    "received_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "applied" BOOLEAN NOT NULL DEFAULT false,
    "ignored_reason" TEXT,
    "payload" JSONB NOT NULL,

    CONSTRAINT "signalwire_call_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "signalwire_recordings" (
    "id" TEXT NOT NULL,
    "provider" TEXT NOT NULL DEFAULT 'SIGNALWIRE',
    "call_id" TEXT,
    "user_id" TEXT,
    "status" "SignalwireRecordingStatus" NOT NULL DEFAULT 'PENDING',
    "storage_key" TEXT,
    "content_type" TEXT,
    "size_bytes" INTEGER,
    "sha256" TEXT,
    "duration_seconds" INTEGER,
    "channels" INTEGER NOT NULL DEFAULT 2,
    "consent_basis" TEXT,
    "upload_attempts" INTEGER NOT NULL DEFAULT 0,
    "upload_error" TEXT,
    "stored_at" TIMESTAMP(3),
    "delete_after" TIMESTAMP(3),
    "deleted_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "signalwire_recordings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "signalwire_contacts" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "e164" TEXT NOT NULL,
    "notes" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "signalwire_contacts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "signalwire_blocked_numbers" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "e164" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "signalwire_blocked_numbers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "signalwire_suppressions" (
    "id" TEXT NOT NULL,
    "e164" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "added_by_user_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "signalwire_suppressions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "signalwire_audit_logs" (
    "id" TEXT NOT NULL,
    "user_id" TEXT,
    "action" TEXT NOT NULL,
    "entity_type" TEXT,
    "entity_id" TEXT,
    "ip_address" TEXT,
    "user_agent" TEXT,
    "metadata" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "signalwire_audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "signalwire_fs_commands" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "fs_call_uuid" TEXT,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "claimed_at" TIMESTAMP(3),
    "completed_at" TIMESTAMP(3),
    "result" JSONB,
    "error" TEXT,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "signalwire_fs_commands_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "signalwire_component_status" (
    "component" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "detail" TEXT,
    "data" JSONB,
    "observed_at" TIMESTAMP(3) NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "signalwire_component_status_pkey" PRIMARY KEY ("component")
);

-- CreateIndex
CREATE INDEX "signalwire_devices_user_id_idx" ON "signalwire_devices"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "signalwire_sip_credentials_username_key" ON "signalwire_sip_credentials"("username");

-- CreateIndex
CREATE INDEX "signalwire_sip_credentials_device_id_expires_at_idx" ON "signalwire_sip_credentials"("device_id", "expires_at");

-- CreateIndex
CREATE INDEX "signalwire_sip_credentials_user_id_idx" ON "signalwire_sip_credentials"("user_id");

-- CreateIndex
CREATE INDEX "signalwire_sip_credentials_expires_at_idx" ON "signalwire_sip_credentials"("expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "signalwire_caller_ids_e164_key" ON "signalwire_caller_ids"("e164");

-- CreateIndex
CREATE INDEX "signalwire_caller_ids_user_id_active_idx" ON "signalwire_caller_ids"("user_id", "active");

-- CreateIndex
CREATE UNIQUE INDEX "signalwire_call_intents_consumed_by_call_uuid_key" ON "signalwire_call_intents"("consumed_by_call_uuid");

-- CreateIndex
CREATE INDEX "signalwire_call_intents_device_id_expires_at_idx" ON "signalwire_call_intents"("device_id", "expires_at");

-- CreateIndex
CREATE INDEX "signalwire_call_intents_expires_at_idx" ON "signalwire_call_intents"("expires_at");

-- CreateIndex
CREATE INDEX "signalwire_call_intents_user_id_created_at_idx" ON "signalwire_call_intents"("user_id", "created_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "signalwire_calls_fs_call_uuid_key" ON "signalwire_calls"("fs_call_uuid");

-- CreateIndex
CREATE UNIQUE INDEX "signalwire_calls_intent_id_key" ON "signalwire_calls"("intent_id");

-- CreateIndex
CREATE INDEX "signalwire_calls_user_id_created_at_idx" ON "signalwire_calls"("user_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "signalwire_calls_status_updated_at_idx" ON "signalwire_calls"("status", "updated_at");

-- CreateIndex
CREATE INDEX "signalwire_calls_provider_call_id_idx" ON "signalwire_calls"("provider_call_id");

-- CreateIndex
CREATE UNIQUE INDEX "signalwire_call_events_dedupe_key_key" ON "signalwire_call_events"("dedupe_key");

-- CreateIndex
CREATE INDEX "signalwire_call_events_call_id_received_at_idx" ON "signalwire_call_events"("call_id", "received_at");

-- CreateIndex
CREATE INDEX "signalwire_call_events_fs_call_uuid_idx" ON "signalwire_call_events"("fs_call_uuid");

-- CreateIndex
CREATE INDEX "signalwire_call_events_event_type_received_at_idx" ON "signalwire_call_events"("event_type", "received_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "signalwire_recordings_storage_key_key" ON "signalwire_recordings"("storage_key");

-- CreateIndex
CREATE INDEX "signalwire_recordings_user_id_created_at_idx" ON "signalwire_recordings"("user_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "signalwire_recordings_status_idx" ON "signalwire_recordings"("status");

-- CreateIndex
CREATE INDEX "signalwire_contacts_user_id_name_idx" ON "signalwire_contacts"("user_id", "name");

-- CreateIndex
CREATE UNIQUE INDEX "signalwire_contacts_user_id_e164_key" ON "signalwire_contacts"("user_id", "e164");

-- CreateIndex
CREATE UNIQUE INDEX "signalwire_blocked_numbers_user_id_e164_key" ON "signalwire_blocked_numbers"("user_id", "e164");

-- CreateIndex
CREATE UNIQUE INDEX "signalwire_suppressions_e164_key" ON "signalwire_suppressions"("e164");

-- CreateIndex
CREATE INDEX "signalwire_audit_logs_user_id_created_at_idx" ON "signalwire_audit_logs"("user_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "signalwire_audit_logs_action_created_at_idx" ON "signalwire_audit_logs"("action", "created_at" DESC);

-- CreateIndex
CREATE INDEX "signalwire_fs_commands_status_created_at_idx" ON "signalwire_fs_commands"("status", "created_at");

-- CreateIndex
CREATE INDEX "signalwire_fs_commands_fs_call_uuid_idx" ON "signalwire_fs_commands"("fs_call_uuid");

-- AddForeignKey
ALTER TABLE "signalwire_sip_credentials" ADD CONSTRAINT "signalwire_sip_credentials_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "signalwire_devices"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "signalwire_call_events" ADD CONSTRAINT "signalwire_call_events_call_id_fkey" FOREIGN KEY ("call_id") REFERENCES "signalwire_calls"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- Provider identity: every provider-scoped row is a SignalWire row, enforced by the database.
ALTER TABLE "signalwire_devices" ADD CONSTRAINT "signalwire_devices_provider_check" CHECK ("provider" = 'SIGNALWIRE');
ALTER TABLE "signalwire_caller_ids" ADD CONSTRAINT "signalwire_caller_ids_provider_check" CHECK ("provider" = 'SIGNALWIRE');
ALTER TABLE "signalwire_calls" ADD CONSTRAINT "signalwire_calls_provider_check" CHECK ("provider" = 'SIGNALWIRE');
ALTER TABLE "signalwire_recordings" ADD CONSTRAINT "signalwire_recordings_provider_check" CHECK ("provider" = 'SIGNALWIRE');
-- Caller IDs and intent destinations are E.164; intents are single-use by construction.
ALTER TABLE "signalwire_caller_ids" ADD CONSTRAINT "signalwire_caller_ids_e164_check" CHECK ("e164" ~ '^\+[1-9][0-9]{6,14}$');
ALTER TABLE "signalwire_call_intents" ADD CONSTRAINT "signalwire_call_intents_kind_check" CHECK ("kind" IN ('pstn', 'echo'));
ALTER TABLE "signalwire_call_intents" ADD CONSTRAINT "signalwire_call_intents_pstn_destination_check" CHECK ("kind" <> 'pstn' OR ("destination_e164" ~ '^\+1[2-9][0-9]{2}[2-9][0-9]{6}$' AND "caller_id_e164" IS NOT NULL));
