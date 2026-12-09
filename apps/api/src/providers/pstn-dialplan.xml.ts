import type { PstnProvider } from '@pstn-twilio/shared';

import { gatewayFor } from './pstn.registry';

/**
 * The dialplan XML the `mod_xml_curl` binding returns for VoIP.ms and Telnyx.
 *
 * Kept as pure functions with no database access so every string that reaches
 * FreeSWITCH can be unit-tested without a switch. Two properties matter more than
 * anything else:
 *
 * 1. **Every interpolated value is validated, not escaped.** FreeSWITCH
 *    variable-expands `<action>` data, and `${name(args)}` executes an API command.
 *    So a `$`, `{` or `(` in a value would be a command-injection vector. The
 *    builders below accept only strings that match a strict pattern and return
 *    `null` rather than emit anything else, which makes an unexpected value a
 *    refusal instead of an escape problem.
 * 2. **The gateway comes from the provider, never from the request.** The caller
 *    cannot influence which carrier a call egresses through.
 */

const E164 = /^\+\d{8,15}$/;
const SAFE_ID = /^[A-Za-z0-9_-]{8,64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SIP_USERNAME = /^sp_[A-Z2-7]{16,24}$/;

export interface InboundAuthorization {
  provider: PstnProvider;
  callId: string;
  providerCallId: string;
  callerIdE164: string;
  calledDidE164: string;
  /** SIP usernames of every live device for the owner. One or more. */
  sipUsernames: string[];
  domain: string;
  ringSeconds: number;
  maxCallMinutes: number;
  record: boolean;
}

export interface OutboundAuthorization {
  provider: PstnProvider;
  callId: string;
  intentId: string;
  deviceId: string;
  callerIdE164: string;
  destinationE164: string;
  domain: string;
  maxCallMinutes: number;
  record: boolean;
}

/** FreeSWITCH's "not found", which makes it use the static dialplan instead. */
export function notFoundDocument(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<document type="freeswitch/xml">
  <section name="result">
    <result status="not found"/>
  </section>
</document>`;
}

/**
 * The dialled number as FreeSWITCH needs to see it in `bridge`. Carriers differ:
 * VoIP.ms documents an 11-digit domestic form and accepts E.164 for international;
 * Telnyx wants E.164 with the `+`.
 */
export function carrierNumber(provider: PstnProvider, e164: string): string | null {
  if (!E164.test(e164)) return null;
  const digits = e164.slice(1);
  if (provider === 'VOIPMS') {
    // US/Canada: 1 + 10 digits, which is what VoIP.ms routes without ambiguity.
    if (/^1[2-9]\d{2}[2-9]\d{6}$/.test(digits)) return digits;
    return digits;
  }
  return e164;
}

/** Parses the caller's number into a value safe to put in an XML attribute. */
export function safeCallerId(raw: string | null | undefined): string {
  const digits = (raw ?? '').replace(/[^\d]/g, '');
  if (digits.length < 8 || digits.length > 15) return 'anonymous';
  return `+${digits}`;
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * The inbound extension: a carrier INVITE becomes a parallel ring of every device
 * the DID's owner has registered.
 *
 * `bridge` with a comma-separated dial string rings all of them at once and the
 * first answer wins; FreeSWITCH cancels the losers itself, so "the first successful
 * answer wins" is the switch's own semantics rather than something the API has to
 * arbitrate after the fact. The call row already exists by the time this XML is
 * returned, so a decline is recorded against a call that is already known.
 */
export function inboundExtensionXml(auth: InboundAuthorization): string | null {
  if (!UUID.test(auth.providerCallId)) return null;
  if (!UUID.test(auth.callId)) return null;
  if (!E164.test(auth.calledDidE164)) return null;
  if (auth.sipUsernames.length === 0 || auth.sipUsernames.length > 16) return null;
  for (const username of auth.sipUsernames) if (!SIP_USERNAME.test(username)) return null;
  if (!/^[a-z0-9.-]{3,64}$/i.test(auth.domain)) return null;

  const caller = safeCallerId(auth.callerIdE164);
  const dialTargets = auth.sipUsernames.map((user) => `user/${user}@${auth.domain}`).join(',');
  const national = auth.calledDidE164.replace(/^\+/, '');

  return `<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<document type="freeswitch/xml">
  <section name="dialplan" description="PSTN inbound authorized by the API">
    <context name="${xmlEscape(carrierContextName(auth.provider))}">
      <extension name="pstn_inbound_authorized" continue="false">
        <condition field="destination_number" expression="^\\+?${national}$">
          <action application="set" data="pstn_provider=${auth.provider}"/>
          <action application="set" data="pstn_call_id=${auth.callId}"/>
          <action application="set" data="call_direction=inbound"/>
          <action application="set" data="domain_name=${auth.domain}"/>
          <action application="set" data="hangup_after_bridge=true"/>
          <action application="set" data="continue_on_fail=true"/>
          <action application="set" data="ignore_early_media=ring_ready"/>
          <action application="set" data="call_timeout=${clampInt(auth.ringSeconds, 5, 120)}"/>
          <action application="set" data="media_timeout=30000"/>
          <action application="set" data="media_hold_timeout=1800000"/>
          <action application="set" data="execute_on_answer=sched_hangup +${clampInt(auth.maxCallMinutes, 1, 240)}m ALLOTTED_TIMEOUT"/>
          <action application="set" data="record_stereo=true"/>
          <action application="set" data="record_path=\${recordings_spool}"/>
          <action application="set" data="record_name=\${uuid}.wav"/>
          <action application="set" data="record_min_sec=\${record_min_sec}"/>
          <action application="set" data="pstn_record=${auth.record ? 'true' : 'false'}"/>
          <action application="set" data="called_did=${auth.calledDidE164}"/>
          <action application="bridge" data="{origination_caller_id_number=${caller},ignore_early_media=true}${dialTargets}"/>
          <action application="hangup" data="NO_ANSWER"/>
        </condition>
      </extension>
    </context>
  </section>
</document>`;
}

/**
 * The outbound extension: the same contract as the BulkVS one, with two changes —
 * the gateway is the provider's own, and the caller ID is the selected number's.
 *
 * This extension is returned only after `SoftphoneIntentsService.authorizeSwitchCall`
 * has verified the device credential, the intent, the destination match and the
 * number's continued ownership, and consumed the intent.
 */
export function outboundExtensionXml(auth: OutboundAuthorization): string | null {
  if (!UUID.test(auth.callId)) return null;
  if (!SAFE_ID.test(auth.intentId) || !SAFE_ID.test(auth.deviceId)) return null;
  if (!E164.test(auth.callerIdE164) || !E164.test(auth.destinationE164)) return null;

  const target = carrierNumber(auth.provider, auth.destinationE164);
  if (!target) return null;
  // The dialled pattern is anchored to the exact authorized number, so a second
  // INVITE for a different number in the same context matches nothing.
  const pattern = auth.destinationE164.replace(/^\+/, '');
  const gateway = gatewayFor(auth.provider);

  return `<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<document type="freeswitch/xml">
  <section name="dialplan" description="PSTN outbound authorized by the API">
    <context name="softphone-internal">
      <extension name="pstn_outbound_authorized" continue="false">
        <condition field="destination_number" expression="^\\+?${pattern}$">
          <action application="set" data="pstn_provider=${auth.provider}"/>
          <action application="set" data="pstn_call_id=${auth.callId}"/>
          <action application="set" data="softphone_caller_id=${auth.callerIdE164}"/>
          <action application="set" data="softphone_intent_id=${auth.intentId}"/>
          <action application="set" data="softphone_device_id=${auth.deviceId}"/>
          <action application="set" data="hangup_after_bridge=true"/>
          <action application="set" data="continue_on_fail=true"/>
          <action application="set" data="ignore_early_media=ring_ready"/>
          <action application="set" data="call_timeout=\${outbound_answer_timeout}"/>
          <action application="set" data="bridge_answer_timeout=\${outbound_answer_timeout}"/>
          <action application="set" data="execute_on_answer=sched_hangup +${clampInt(auth.maxCallMinutes, 1, 240)}m ALLOTTED_TIMEOUT"/>
          <action application="set" data="media_timeout=30000"/>
          <action application="set" data="media_hold_timeout=1800000"/>
          <action application="set" data="inherit_codec=true"/>
          <action application="set" data="effective_caller_id_number=${auth.callerIdE164}"/>
          <action application="set" data="effective_caller_id_name=${pstnCallerName(auth.provider)}"/>
          <action application="set" data="record_stereo=true"/>
          <action application="set" data="record_path=\${recordings_spool}"/>
          <action application="set" data="record_name=\${uuid}.wav"/>
          <action application="set" data="record_min_sec=\${record_min_sec}"/>
          <action application="set" data="pstn_record=${auth.record ? 'true' : 'false'}"/>
          <action application="bridge" data="sofia/gateway/${gateway}/${target}"/>
        </condition>
      </extension>
    </context>
  </section>
</document>`;
}

function pstnCallerName(provider: PstnProvider): string {
  return provider === 'VOIPMS' ? 'VoIP.ms' : 'Telnyx';
}

function carrierContextName(provider: PstnProvider): string {
  return provider === 'VOIPMS' ? 'voipms-carrier' : 'telnyx-carrier';
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(Math.max(Math.trunc(value), min), max);
}
