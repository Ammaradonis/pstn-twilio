import { Body, Controller, Header, HttpCode, Logger, Post, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { nanpaNationalNumber } from '@pstn-twilio/shared';

import { SoftphoneDirectoryGuard } from './softphone-directory.guard';
import { SoftphoneIntentsService } from './softphone-intents.service';
import type { SwitchAuthorization } from './softphone-intents.service';

/** The dialplan context the browser-facing `internal` SIP profile routes into. */
export const SOFTPHONE_CONTEXT = 'softphone-internal';

/**
 * The `mod_xml_curl` DIALPLAN binding: FreeSWITCH asks here before it routes any call.
 *
 * This is what makes a call intent mean something. The browser's INVITE carries only
 * the intent id (`X-Softphone-Intent`); the API checks it against the digest-authenticated
 * SIP user, the dialled number and the intent's expiry, consumes it, and only then returns
 * an extension that bridges to the carrier with the caller ID from the database.
 *
 * Every other answer is FreeSWITCH's "not found" result with HTTP 200, which makes
 * FreeSWITCH use its static dialplan instead. In `softphone-internal` that dialplan no
 * longer bridges anything: it refuses emergency and premium numbers with a tone and
 * every other number with 403. So an unknown, expired, reused, foreign or mistyped intent,
 * an API outage, or a call in any other context, can never reach the carrier.
 *
 * Authentication is the same HTTP Basic secret as the directory binding
 * (`SoftphoneDirectoryGuard`): both are `mod_xml_curl`, which cannot sign a body.
 */
@Controller('softphone/dialplan')
@UseGuards(SoftphoneDirectoryGuard)
export class SoftphoneDialplanController {
  private readonly logger = new Logger(SoftphoneDialplanController.name);

  constructor(private readonly intents: SoftphoneIntentsService) {}

  @Post()
  // mod_xml_curl accepts exactly 200; Nest answers a POST with 201 by default.
  @HttpCode(200)
  @Header('Content-Type', 'text/xml; charset=utf-8')
  @Throttle({ short: { limit: 300, ttl: 60_000 } })
  async lookup(@Body() body: Record<string, string | undefined>): Promise<string> {
    try {
      if (body?.['section'] !== 'dialplan') return notFound();
      // `Hunt-*` describes the hunt in progress (it differs from `Caller-*` after a
      // transfer); older builds only send `Caller-*`.
      const context = body['Hunt-Context'] ?? body['Caller-Context'] ?? '';
      if (context !== SOFTPHONE_CONTEXT) return notFound();

      const intentId = body['variable_sip_h_X-Softphone-Intent'] ?? '';
      const sipUsername = body['variable_sip_auth_username'] ?? '';
      const result = await this.intents.authorizeSwitchCall({
        intentId,
        sipUsername,
        destination: body['Hunt-Destination-Number'] ?? body['Caller-Destination-Number'] ?? '',
        providerCallId: body['Unique-ID'] ?? body['variable_uuid'] ?? '',
      });

      if (!result.ok) {
        // Which fields were present, never their values.
        this.logger.warn(
          `Call refused at the switch: ${result.reason} ` +
            `(intent header ${intentId ? 'present' : 'absent'}, ` +
            `auth user ${sipUsername ? 'present' : 'absent'})`,
        );
        return notFound();
      }

      // Additive: this binding serves the BulkVS carrier only. A VoIP.ms or Telnyx
      // intent is left untouched (the intent has already been consumed, but consume
      // is idempotent for the same channel uuid) and the second `mod_xml_curl`
      // dialplan binding answers it with its own gateway. Returning "not found" here
      // is what makes that fall-through possible, and it keeps this controller's
      // output byte-identical for every BulkVS call.
      if (result.provider !== 'BULKVS') {
        this.logger.log(
          `Intent ${result.intentId} belongs to ${result.provider}; deferring to the PSTN dialplan binding`,
        );
        return notFound();
      }

      const xml = authorizedExtensionXml(result);
      if (!xml) {
        this.logger.error('Authorized call had a value that failed the XML safety check');
        return notFound();
      }
      this.logger.log(`Call authorized at the switch for intent ${result.intentId}`);
      return xml;
    } catch (error) {
      this.logger.warn(
        `Dialplan lookup failed closed: ${error instanceof Error ? error.message : 'unknown'}`,
      );
      return notFound();
    }
  }
}

export function notFound(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<document type="freeswitch/xml">
  <section name="result">
    <result status="not found"/>
  </section>
</document>`;
}

const SAFE_ID = /^[A-Za-z0-9_-]{8,64}$/;
const E164_NANPA = /^\+1[2-9]\d{2}[2-9]\d{6}$/;

/**
 * The extension for one authorized call. It mirrors what `softphone_outbound.xml` used
 * to do statically, with the caller ID fixed by the server.
 *
 * Every interpolated value is re-validated here against a strict pattern, and the
 * function returns null rather than emit anything else. That matters beyond XML
 * escaping: FreeSWITCH variable-expands `set` data, and `${name(args)}` runs an API
 * command, so a `$`, `{` or `(` must never reach this template.
 *
 * `${carrier_gateway_name}` and friends are FreeSWITCH globals (`X-PRE-PROCESS set` in
 * vars.xml), expanded at run time. The `$` is escaped so that TypeScript leaves it alone.
 */
export function authorizedExtensionXml(
  call: Extract<SwitchAuthorization, { ok: true }>,
): string | null {
  const national = nanpaNationalNumber(call.destinationE164);
  if (!national || !/^\d{10}$/.test(national)) return null;
  if (!E164_NANPA.test(call.callerIdE164)) return null;
  if (!SAFE_ID.test(call.intentId) || !SAFE_ID.test(call.deviceId)) return null;
  const callerId = call.callerIdE164;

  return `<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<document type="freeswitch/xml">
  <section name="dialplan" description="Softphone call authorized by the API">
    <context name="${SOFTPHONE_CONTEXT}">
      <extension name="softphone_outbound_authorized" continue="false">
        <condition field="destination_number" expression="^\\+?1?${national}$">
          <action application="set" data="softphone_caller_id=${callerId}"/>
          <action application="set" data="softphone_intent_id=${call.intentId}"/>
          <action application="set" data="softphone_device_id=${call.deviceId}"/>
          <action application="set" data="hangup_after_bridge=true"/>
          <action application="set" data="continue_on_fail=true"/>
          <action application="set" data="ignore_early_media=ring_ready"/>
          <action application="set" data="call_timeout=\${outbound_answer_timeout}"/>
          <action application="set" data="bridge_answer_timeout=\${outbound_answer_timeout}"/>
          <action application="set" data="execute_on_answer=sched_hangup +\${max_call_minutes}m ALLOTTED_TIMEOUT"/>
          <action application="set" data="media_timeout=30000"/>
          <action application="set" data="media_hold_timeout=1800000"/>
          <action application="set" data="inherit_codec=true"/>
          <action application="set" data="effective_caller_id_number=${callerId}"/>
          <action application="set" data="effective_caller_id_name=Softphone"/>
          <action application="set" data="sip_h_P-Asserted-Identity=&lt;sip:${callerId}@\${carrier_sip_domain}&gt;"/>
          <action application="set" data="record_stereo=true"/>
          <action application="set" data="record_path=\${recordings_spool}"/>
          <action application="set" data="record_name=\${uuid}.wav"/>
          <action application="set" data="record_min_sec=\${record_min_sec}"/>
          <action application="bridge" data="sofia/gateway/\${carrier_gateway_name}/1${national}"/>
        </condition>
      </extension>
    </context>
  </section>
</document>`;
}
