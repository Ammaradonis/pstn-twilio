/**
 * Parses a FreeSWITCH `mod_json_cdr` record into the fields the call ledger needs.
 *
 * Tolerant of the module's three delivery shapes (raw JSON body; form field `cdr=<json>`;
 * a JSON string) and of URL-encoded variable values (`encode-values=true`, the module's
 * default), so a config difference on the host cannot silently drop CDRs.
 *
 * Legs, from FreeSWITCH's point of view:
 *   A = direction "inbound": the browser's leg into the switch. Its uuid is the call's id.
 *   B = direction "outbound": the switch's leg to SignalWire. It carries the carrier codec,
 *       the gateway and the carrier's own SIP failure code.
 */

export interface SignalwireParsedCdr {
  leg: 'A' | 'B';
  uuid: string;
  /** For a B leg, the A leg it was bridged from. */
  aLegUuid: string | null;
  callId: string | null;
  intentId: string | null;
  answered: boolean;
  durationSeconds: number | null;
  billsec: number | null;
  startedAt: Date | null;
  progressAt: Date | null;
  progressMediaAt: Date | null;
  answeredAt: Date | null;
  endedAt: Date | null;
  hangupCause: string | null;
  sipCode: number | null;
  sipReason: string | null;
  disposition: string | null;
  codec: string | null;
  gatewayName: string | null;
  destination: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function decode(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const text = String(value);
  if (!text) return null;
  if (!/%[0-9a-f]{2}/i.test(text)) return text;
  try {
    return decodeURIComponent(text.replace(/\+/g, ' '));
  } catch {
    return text;
  }
}

function int(value: unknown): number | null {
  const text = decode(value);
  if (text === null) return null;
  const parsed = Number.parseInt(text, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

function epoch(value: unknown): Date | null {
  const seconds = int(value);
  return seconds && seconds > 0 ? new Date(seconds * 1000) : null;
}

function uuidOrNull(value: unknown): string | null {
  const text = decode(value);
  return text && UUID.test(text) ? text.toLowerCase() : null;
}

function sipCodeFrom(...candidates: unknown[]): number | null {
  for (const candidate of candidates) {
    const text = decode(candidate);
    if (!text) continue;
    const match = /(?:^|sip:)(\d{3})$/.exec(text.trim());
    if (match) return Number(match[1]);
  }
  return null;
}

/** Accepts whatever the controller received and returns the CDR object, or null. */
export function unwrapSignalwireCdrBody(body: unknown): Record<string, unknown> | null {
  if (!body) return null;
  if (typeof body === 'string') {
    try {
      return unwrapSignalwireCdrBody(JSON.parse(body));
    } catch {
      return null;
    }
  }
  if (typeof body !== 'object') return null;
  const record = body as Record<string, unknown>;
  if (typeof record['cdr'] === 'string') return unwrapSignalwireCdrBody(record['cdr']);
  if (record['variables'] && typeof record['variables'] === 'object') return record;
  return null;
}

export function parseSignalwireCdr(body: unknown): SignalwireParsedCdr | null {
  const cdr = unwrapSignalwireCdrBody(body);
  if (!cdr) return null;
  const v = cdr['variables'] as Record<string, unknown>;
  const channel = (cdr['channel_data'] ?? {}) as Record<string, unknown>;
  const uuid = uuidOrNull(v['uuid']);
  if (!uuid) return null;
  const direction = decode(v['direction']) ?? decode(channel['direction']) ?? 'inbound';
  const leg: 'A' | 'B' = direction === 'outbound' ? 'B' : 'A';
  const answeredAt = epoch(v['answer_epoch']);
  const billsec = int(v['billsec']);
  return {
    leg,
    uuid,
    aLegUuid:
      leg === 'B' ? (uuidOrNull(v['originating_leg_uuid']) ?? uuidOrNull(v['signal_bond'])) : null,
    callId: uuidOrNull(v['signalwire_call_id']),
    intentId: uuidOrNull(v['signalwire_intent_id']),
    answered: Boolean(answeredAt) || (billsec ?? 0) > 0,
    durationSeconds: int(v['duration']),
    billsec,
    startedAt: epoch(v['start_epoch']),
    progressAt: epoch(v['progress_epoch']),
    progressMediaAt: epoch(v['progress_media_epoch']),
    answeredAt,
    endedAt: epoch(v['end_epoch']),
    hangupCause: decode(v['hangup_cause']),
    sipCode:
      leg === 'A'
        ? sipCodeFrom(
            v['last_bridge_proto_specific_hangup_cause'],
            v['sip_invite_failure_status'],
            v['sip_term_status'],
            v['proto_specific_hangup_cause'],
          )
        : sipCodeFrom(
            v['sip_invite_failure_status'],
            v['sip_term_status'],
            v['proto_specific_hangup_cause'],
          ),
    sipReason: decode(v['sip_invite_failure_phrase'])?.slice(0, 120) ?? null,
    disposition: decode(v['sip_hangup_disposition']),
    codec: decode(v['read_codec']) ?? decode(v['write_codec']),
    gatewayName: decode(v['sip_gateway_name']),
    destination: decode(v['destination_number']) ?? decode(v['caller_destination_number']),
  };
}
