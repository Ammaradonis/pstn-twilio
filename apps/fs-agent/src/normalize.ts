/**
 * Translates raw FreeSWITCH Event Socket frames into the narrow, normalised events
 * the API accepts.
 *
 * All the FreeSWITCH-specific knowledge lives here, on purpose: the API should not
 * need to know that a SIP response code hides in `variable_sip_term_status`, or that
 * `Event-Sequence` is what makes a frame unique. Keeping this transformation on the
 * media-server host also means a new FreeSWITCH release only requires redeploying the
 * agent, not the API.
 */

export interface NormalizedEvent {
  eventType: string;
  dedupeKey: string;
  providerCallId: string;
  occurredAt: string | null;
  direction?: 'INBOUND' | 'OUTBOUND';
  fromE164?: string | null;
  toE164?: string | null;
  intentId?: string | null;
  deviceId?: string | null;
  legRole?: 'A' | 'B' | null;
  otherLegId?: string | null;
  sipResponseCode?: number | null;
  hangupCause?: string | null;
  recordingPath?: string | null;
  recordingDurationSeconds?: number | null;
  raw?: Record<string, unknown>;
}

/** Channel events the API understands. Everything else is dropped, not forwarded. */
const CHANNEL_EVENTS = new Set([
  'CHANNEL_CREATE',
  'CHANNEL_PROGRESS',
  'CHANNEL_PROGRESS_MEDIA',
  'CHANNEL_ANSWER',
  'CHANNEL_BRIDGE',
  'CHANNEL_HOLD',
  'CHANNEL_UNHOLD',
  'CHANNEL_HANGUP_COMPLETE',
]);

/** Fields forwarded in `raw`. A whitelist, so a caller's SIP headers or credentials
 *  captured in a channel variable cannot leak into the database. */
const RAW_WHITELIST = [
  'Event-Name',
  'Unique-ID',
  'Other-Leg-Unique-ID',
  'Call-Direction',
  'Channel-Call-State',
  'Hangup-Cause',
  'variable_sip_term_status',
  'variable_sip_hangup_disposition',
  'variable_last_bridge_hangup_cause',
  'variable_bridge_hangup_cause',
  'variable_bridge_uuid',
  'variable_duration',
  'variable_billsec',
  'variable_answer_epoch',
  'variable_end_epoch',
  'variable_record_ms',
];

/**
 * Builds the event the API stores. Returns null when the frame is not something the
 * call ledger should see — a busy media server produces many frames per call and
 * forwarding all of them would flood the ledger without adding a fact.
 */
export function normalizeEslEvent(fields: Record<string, string>): NormalizedEvent | null {
  const eventName = fields['Event-Name'] ?? '';
  const uniqueId = fields['Unique-ID'] ?? fields['Channel-Call-UUID'] ?? '';
  if (!uniqueId) return null;

  if (eventName === 'RECORD_STOP') {
    const path = fields['Record-File-Path'] ?? fields['variable_record_file'] ?? '';
    if (!path) return null;
    return {
      eventType: 'RECORD_STOP',
      dedupeKey: `fs:RECORD_STOP:${uniqueId}:${fields['Event-Sequence'] ?? path}`,
      providerCallId: uniqueId,
      occurredAt: epochToIso(fields['Event-Date-Timestamp']),
      direction: directionOf(fields),
      // Record-Length is milliseconds in mod_dptools' RECORD_STOP.
      recordingPath: path,
      recordingDurationSeconds: msToSeconds(
        fields['Record-Length'] ?? fields['variable_record_ms'],
      ),
      legRole: legRoleOf(fields),
      otherLegId: fields['Other-Leg-Unique-ID'] ?? fields['variable_bridge_uuid'] ?? null,
      raw: pick(fields, RAW_WHITELIST),
    };
  }

  if (eventName === 'CHANNEL_HANGUP_COMPLETE') {
    return base(eventName, uniqueId, fields, {
      hangupCause: fields['Hangup-Cause'] ?? fields['variable_last_bridge_hangup_cause'] ?? null,
      sipResponseCode: sipCodeOf(fields),
      otherLegId: fields['Other-Leg-Unique-ID'] ?? null,
    });
  }

  if (!CHANNEL_EVENTS.has(eventName)) return null;

  return base(eventName, uniqueId, fields, {
    otherLegId: fields['Other-Leg-Unique-ID'] ?? null,
    sipResponseCode: eventName === 'CHANNEL_HANGUP_COMPLETE' ? sipCodeOf(fields) : null,
  });
}

function base(
  eventName: string,
  uniqueId: string,
  fields: Record<string, string>,
  extra: Partial<NormalizedEvent>,
): NormalizedEvent {
  return {
    eventType: eventName,
    dedupeKey: `fs:${eventName}:${uniqueId}:${fields['Event-Sequence'] ?? fields['Event-Date-Timestamp'] ?? '0'}`,
    providerCallId: uniqueId,
    occurredAt: epochToIso(fields['Event-Date-Timestamp'] ?? fields['variable_end_epoch']),
    direction: directionOf(fields),
    fromE164: callerOf(fields),
    toE164: destinationOf(fields),
    // Set by the dialplan from the intent the browser's INVITE carried.
    intentId: fields['variable_softphone_intent_id'] ?? null,
    // Set by the dialplan when FreeSWITCH originates to a registered device.
    deviceId: fields['variable_softphone_device_id'] ?? null,
    legRole: legRoleOf(fields),
    raw: pick(fields, RAW_WHITELIST),
    ...extra,
  };
}

/**
 * `Call-Direction` is `inbound` when FreeSWITCH received the INVITE and `outbound`
 * when it sent one. For a carrier-facing A-leg that is exactly the call's direction;
 * for a browser-facing B-leg it is the opposite, so it is only trusted on the A-leg.
 */
function directionOf(fields: Record<string, string>): 'INBOUND' | 'OUTBOUND' | undefined {
  const role = legRoleOf(fields);
  if (role === 'B') return undefined;
  const raw = (fields['Call-Direction'] ?? '').toLowerCase();
  if (raw === 'inbound') return 'INBOUND';
  if (raw === 'outbound') return 'OUTBOUND';
  return undefined;
}

/**
 * A-leg is the leg FreeSWITCH itself owns. `Other-Leg-Unique-ID` is set on the leg
 * that has a bridge, and both legs report each other, so the discriminator is the
 * presence of a `variable_bridge_uuid` that differs from this channel's id.
 */
function legRoleOf(fields: Record<string, string>): 'A' | 'B' | null {
  const bridgeUuid = fields['variable_bridge_uuid'];
  const uniqueId = fields['Unique-ID'];
  if (bridgeUuid && uniqueId && bridgeUuid !== uniqueId) return 'B';
  if (bridgeUuid && uniqueId && bridgeUuid === uniqueId) return 'A';
  const other = fields['Other-Leg-Unique-ID'];
  if (other && other.length > 0) return 'A';
  return null;
}

function callerOf(fields: Record<string, string>): string | null {
  // The *effective* caller ID wins: the dialplan sets it explicitly from the owned
  // DID, so it is the number the carrier will actually present. `Caller-Caller-ID-Number`
  // can still be `anonymous` when a caller withholds, which is why it is the fallback
  // rather than the first choice.
  const value =
    fields['variable_effective_caller_id_number'] ??
    fields['Caller-Caller-ID-Number'] ??
    fields['variable_originator'] ??
    '';
  return e164(value);
}

function destinationOf(fields: Record<string, string>): string | null {
  const value =
    fields['Caller-Destination-Number'] ??
    fields['variable_destination_number'] ??
    fields['variable_effective_destination_number'] ??
    '';
  return e164(value);
}

function e164(value: string): string | null {
  if (!value) return null;
  const digits = value.replace(/[^\d+]/g, '');
  if (digits.startsWith('+')) return digits;
  // FreeSWITCH dials the national number for a NANPA gateway, so a bare 10-digit
  // destination is normalised back to E.164 here rather than being stored raw.
  if (/^\d{10}$/.test(digits)) return `+1${digits}`;
  if (/^1\d{10}$/.test(digits)) return `+${digits}`;
  if (/^\d{5,15}$/.test(digits)) return `+${digits}`;
  return null;
}

function sipCodeOf(fields: Record<string, string>): number | null {
  const candidates = [
    fields['variable_sip_term_status'],
    fields['variable_sip_invite_failure_status'],
    fields['variable_last_bridge_proto_specific_hangup_cause'],
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const match = candidate.match(/\b(\d{3})\b/);
    if (match) {
      const code = Number(match[1]);
      if (code >= 100 && code <= 699) return code;
    }
  }
  return null;
}

function msToSeconds(value: string | undefined): number | null {
  if (!value) return null;
  const ms = Number(value);
  if (!Number.isFinite(ms) || ms < 0) return null;
  return Math.round(ms / 100) / 10;
}

/**
 * FreeSWITCH timestamps are microseconds since the epoch.
 * `Event-Date-Timestamp` is always present on channel events.
 */
export function epochToIso(value: string | undefined): string | null {
  if (!value) return null;
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  // Guard against a seconds value being mistaken for microseconds.
  const ms =
    numeric > 1e15 ? Math.floor(numeric / 1000) : numeric > 1e12 ? numeric : numeric * 1000;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function pick(fields: Record<string, string>, keys: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (fields[key] !== undefined) out[key] = fields[key];
  }
  return out;
}
