-- Incoming calls become a per-number setting: the toggle in Settings decides
-- whether a Twilio number accepts them. On, the call rings the browser; off,
-- the voice webhook answers with <Reject reason="busy"/> so the caller hears a
-- busy signal and no call row, ring event or push is created. Outbound calls,
-- texts and the number's rental are unaffected.
--
-- Until now the rule was a hardcoded block on the 877 demo number, so that
-- number starts switched off and every other number starts switched on.

ALTER TABLE "phone_numbers"
    ADD COLUMN "inbound_calls_enabled" BOOLEAN NOT NULL DEFAULT true;

UPDATE "phone_numbers"
   SET "inbound_calls_enabled" = false
 WHERE "phone_number_e164" = '+18776524532';
