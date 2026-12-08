/**
 * XML the SignalWire FreeSWITCH receives from `mod_xml_curl`. Pure functions, so every
 * byte the switch can be told is unit-tested.
 *
 * Two independent defences per value:
 *   1. Strict shape validation. FreeSWITCH variable-expands `set` data and `${cmd(args)}`
 *      runs an API command, so `$`, `{`, `(`, `<`, `"` and `&` must never reach a
 *      template. A value that fails its pattern makes the builder return `null`, and the
 *      caller answers "not found" (fail closed).
 *   2. XML escaping on top, for values that are allowed to contain dots or dashes.
 */

/** The dialplan context the SignalWire browser profile routes into. */
export const SIGNALWIRE_CONTEXT = 'signalwire_users';

const SAFE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_USERNAME = /^sw_[A-Z2-7]{20}$/;
const SAFE_DOMAIN =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const SAFE_A1 = /^[0-9a-f]{32}$/;
const SAFE_GATEWAY = /^sw_[a-z0-9_]{1,40}$/;
const NANPA_E164 = /^\+1([2-9]\d{2}[2-9]\d{6})$/;
const SAFE_EXTENSION = /^\d{3,6}$/;

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

const HEADER = '<?xml version="1.0" encoding="UTF-8" standalone="no"?>';

/** FreeSWITCH's "not found": it then uses its static config, which refuses. */
export function signalwireNotFoundXml(): string {
  return `${HEADER}
<document type="freeswitch/xml">
  <section name="result">
    <result status="not found"/>
  </section>
</document>`;
}

export interface SignalwireDirectoryUser {
  username: string;
  a1Hash: string;
  domain: string;
  deviceId: string;
  userId: string;
}

/**
 * One device in the directory.
 *
 * `user_context` pins the device to the SignalWire context; nothing else is granted:
 * no caller-ID variables a device could rely on, no `toll_allow`, no voicemail, no
 * groups. The `<users>` wrapper is required: FreeSWITCH does not find a `<user>` placed
 * directly inside `<group>` (learned on the BulkVS stack: "Can't find user" → 403).
 */
export function signalwireDirectoryXml(user: SignalwireDirectoryUser): string | null {
  if (!SAFE_USERNAME.test(user.username)) return null;
  if (!SAFE_A1.test(user.a1Hash)) return null;
  if (!SAFE_DOMAIN.test(user.domain)) return null;
  if (!SAFE_UUID.test(user.deviceId) || !SAFE_UUID.test(user.userId)) return null;
  return `${HEADER}
<document type="freeswitch/xml">
  <section name="directory">
    <domain name="${escapeXml(user.domain)}">
      <params>
        <param name="dial-string" value="{^^:sip_invite_domain=\${dialed_domain}:presence_id=\${dialed_user}@\${dialed_domain}}\${sofia_contact(\${dialed_user}@\${dialed_domain})}"/>
      </params>
      <groups>
        <group name="signalwire">
          <users>
            <user id="${escapeXml(user.username)}">
              <params>
                <param name="a1-hash" value="${escapeXml(user.a1Hash)}"/>
              </params>
              <variables>
                <variable name="user_context" value="${SIGNALWIRE_CONTEXT}"/>
                <variable name="signalwire_device_id" value="${escapeXml(user.deviceId)}"/>
                <variable name="signalwire_user_id" value="${escapeXml(user.userId)}"/>
              </variables>
            </user>
          </users>
        </group>
      </groups>
    </domain>
  </section>
</document>`;
}

export interface SignalwirePstnAuthorization {
  callId: string;
  intentId: string;
  deviceId: string;
  destinationE164: string;
  callerIdE164: string;
  gatewayName: string;
  maxCallSeconds: number;
}

/**
 * The one extension that reaches the carrier, for one authorized call.
 *
 *   - Exactly one gateway. `continue_on_fail=false`: a SignalWire failure ends the call;
 *     nothing can fall through to another route, provider or the BulkVS stack (which is
 *     a different server and is not configured here at all).
 *   - The carrier leg is SDES-SRTP (`rtp_secure_media_outbound=mandatory`) with
 *     PCMU/PCMA only: SignalWire charges an Opus surcharge when it transcodes Opus.
 *   - No P-Asserted-Identity / Identity header is set. SignalWire takes the PSTN caller
 *     ID from the SIP credential's `send_as`; this platform does not fabricate identity.
 *   - `sip_copy_custom_headers=false` keeps the browser's X-SW-Intent header off the
 *     carrier INVITE.
 *   - `ignore_early_media=false` relays the carrier's 183 audio (ringback,
 *     announcements) so the caller never hears dead silence; the browser stops its own
 *     ringback when early media starts, so there is no double ringback.
 *   - Ghost-call bounds: `media_timeout` (30 s of no RTP while active), `media_hold_timeout`
 *     (30 min on hold) and a hard `sched_hangup` at the per-call ceiling.
 */
export function signalwirePstnExtensionXml(auth: SignalwirePstnAuthorization): string | null {
  const dest = NANPA_E164.exec(auth.destinationE164);
  if (!dest) return null;
  if (!/^\+[1-9]\d{6,14}$/.test(auth.callerIdE164)) return null;
  if (
    !SAFE_UUID.test(auth.callId) ||
    !SAFE_UUID.test(auth.intentId) ||
    !SAFE_UUID.test(auth.deviceId)
  )
    return null;
  if (!SAFE_GATEWAY.test(auth.gatewayName)) return null;
  const maxSeconds = Math.trunc(auth.maxCallSeconds);
  if (!Number.isFinite(maxSeconds) || maxSeconds < 60 || maxSeconds > 14_400) return null;
  const national = dest[1];

  const bridgeVars = [
    "absolute_codec_string='PCMU,PCMA'",
    'rtp_secure_media_outbound=mandatory:AES_CM_128_HMAC_SHA1_80',
    `origination_caller_id_number=${auth.callerIdE164}`,
    'sip_cid_type=none',
    'leg_timeout=60',
  ].join(',');

  return `${HEADER}
<document type="freeswitch/xml">
  <section name="dialplan" description="SignalWire call authorized by the API">
    <context name="${SIGNALWIRE_CONTEXT}">
      <extension name="signalwire_pstn_authorized" continue="false">
        <condition field="destination_number" expression="^\\+?1?${national}$">
          <action application="set" data="signalwire_call_id=${auth.callId}"/>
          <action application="set" data="signalwire_intent_id=${auth.intentId}"/>
          <action application="set" data="signalwire_device_id=${auth.deviceId}"/>
          <action application="export" data="signalwire_call_id=${auth.callId}"/>
          <action application="set" data="sip_copy_custom_headers=false"/>
          <action application="set" data="hangup_after_bridge=true"/>
          <action application="set" data="continue_on_fail=false"/>
          <action application="set" data="ignore_early_media=false"/>
          <action application="set" data="call_timeout=60"/>
          <action application="set" data="bridge_answer_timeout=60"/>
          <action application="set" data="media_timeout=30000"/>
          <action application="set" data="media_hold_timeout=1800000"/>
          <action application="set" data="execute_on_answer=sched_hangup +${maxSeconds} ALLOTTED_TIMEOUT"/>
          <action application="set" data="effective_caller_id_number=${auth.callerIdE164}"/>
          <action application="bridge" data="{${bridgeVars}}sofia/gateway/${auth.gatewayName}/+1${national}"/>
        </condition>
      </extension>
    </context>
  </section>
</document>`;
}

export interface SignalwireEchoAuthorization {
  callId: string;
  intentId: string;
  deviceId: string;
  extension: string;
}

/**
 * The echo test: answered by FreeSWITCH itself, never bridged, at no carrier cost. It
 * proves browser → WSS → digest → ICE → DTLS-SRTP → RTP both ways → FreeSWITCH. It
 * proves nothing about the carrier.
 */
export function signalwireEchoExtensionXml(auth: SignalwireEchoAuthorization): string | null {
  if (!SAFE_EXTENSION.test(auth.extension)) return null;
  if (
    !SAFE_UUID.test(auth.callId) ||
    !SAFE_UUID.test(auth.intentId) ||
    !SAFE_UUID.test(auth.deviceId)
  )
    return null;
  return `${HEADER}
<document type="freeswitch/xml">
  <section name="dialplan" description="SignalWire echo test authorized by the API">
    <context name="${SIGNALWIRE_CONTEXT}">
      <extension name="signalwire_echo_authorized" continue="false">
        <condition field="destination_number" expression="^${auth.extension}$">
          <action application="set" data="signalwire_call_id=${auth.callId}"/>
          <action application="set" data="signalwire_intent_id=${auth.intentId}"/>
          <action application="set" data="signalwire_device_id=${auth.deviceId}"/>
          <action application="set" data="media_timeout=30000"/>
          <action application="answer"/>
          <action application="sched_hangup" data="+120 ALLOTTED_TIMEOUT"/>
          <action application="sleep" data="500"/>
          <action application="echo"/>
        </condition>
      </extension>
    </context>
  </section>
</document>`;
}
