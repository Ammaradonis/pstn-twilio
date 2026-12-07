import { describe, expect, it } from 'vitest';

import { epochToIso, normalizeEslEvent } from './normalize';

const BASE = {
  'Event-Name': 'CHANNEL_CREATE',
  'Unique-ID': 'a1b2c3d4-0000-0000-0000-000000000001',
  'Event-Sequence': '1042',
  'Event-Date-Timestamp': '1767225600000000',
  'Call-Direction': 'inbound',
  'Caller-Caller-ID-Number': '12125550199',
  'Caller-Destination-Number': '16672206726',
};

describe('normalizeEslEvent — channel lifecycle', () => {
  it('maps CHANNEL_CREATE with E.164 caller and destination', () => {
    const event = normalizeEslEvent(BASE);
    expect(event).not.toBeNull();
    expect(event!.eventType).toBe('CHANNEL_CREATE');
    expect(event!.providerCallId).toBe(BASE['Unique-ID']);
    expect(event!.direction).toBe('INBOUND');
    expect(event!.fromE164).toBe('+12125550199');
    expect(event!.toE164).toBe('+16672206726');
    expect(event!.occurredAt).toBe('2026-01-01T00:00:00.000Z');
  });

  it('builds a dedupe key from event name, channel id and sequence', () => {
    const event = normalizeEslEvent(BASE)!;
    expect(event.dedupeKey).toBe(`fs:CHANNEL_CREATE:${BASE['Unique-ID']}:1042`);
  });

  it('gives two frames of the same event different dedupe keys via the sequence', () => {
    const a = normalizeEslEvent(BASE)!;
    const b = normalizeEslEvent({ ...BASE, 'Event-Sequence': '1043' })!;
    expect(a.dedupeKey).not.toBe(b.dedupeKey);
  });

  it.each(['CHANNEL_PROGRESS', 'CHANNEL_PROGRESS_MEDIA', 'CHANNEL_ANSWER', 'CHANNEL_BRIDGE'])(
    'forwards %s',
    (name) => {
      expect(normalizeEslEvent({ ...BASE, 'Event-Name': name })?.eventType).toBe(name);
    },
  );

  it('drops events the ledger does not need', () => {
    for (const name of ['RE_SCHEDULE', 'HEARTBEAT', 'CUSTOM', 'SOFIA_REGISTER', 'CHANNEL_HANGUP']) {
      expect(normalizeEslEvent({ ...BASE, 'Event-Name': name })).toBeNull();
    }
  });

  it('drops a frame with no channel id rather than storing an unkeyable event', () => {
    const { 'Unique-ID': _omitted, ...noId } = BASE;
    expect(normalizeEslEvent(noId)).toBeNull();
  });
});

describe('normalizeEslEvent — hangup and SIP codes', () => {
  it('reads the SIP terminal status from variable_sip_term_status', () => {
    const event = normalizeEslEvent({
      ...BASE,
      'Event-Name': 'CHANNEL_HANGUP_COMPLETE',
      'Hangup-Cause': 'CALL_REJECTED',
      variable_sip_term_status: '486',
    })!;
    expect(event.sipResponseCode).toBe(486);
    expect(event.hangupCause).toBe('CALL_REJECTED');
  });

  it('extracts a 3-digit code from a prefixed proto-specific cause', () => {
    const event = normalizeEslEvent({
      ...BASE,
      'Event-Name': 'CHANNEL_HANGUP_COMPLETE',
      variable_last_bridge_proto_specific_hangup_cause: 'sip:403',
    })!;
    expect(event.sipResponseCode).toBe(403);
  });

  it('refuses a code outside the SIP range', () => {
    const event = normalizeEslEvent({
      ...BASE,
      'Event-Name': 'CHANNEL_HANGUP_COMPLETE',
      variable_sip_term_status: '999',
    })!;
    expect(event.sipResponseCode).toBeNull();
  });

  it('falls back to the last bridge cause when there is no term status', () => {
    const event = normalizeEslEvent({
      ...BASE,
      'Event-Name': 'CHANNEL_HANGUP_COMPLETE',
      variable_last_bridge_hangup_cause: 'NO_ANSWER',
    })!;
    expect(event.hangupCause).toBe('NO_ANSWER');
  });
});

describe('normalizeEslEvent — caller ID and destination forms', () => {
  it.each([
    ['12125550199', '+12125550199'],
    ['+12125550199', '+12125550199'],
    ['2125550199', '+12125550199'],
  ])('normalises caller %s to %s', (input, expected) => {
    const event = normalizeEslEvent({ ...BASE, 'Caller-Caller-ID-Number': input })!;
    expect(event.fromE164).toBe(expected);
  });

  it('prefers the effective caller id over the raw one', () => {
    const event = normalizeEslEvent({
      ...BASE,
      'Caller-Caller-ID-Number': 'anonymous',
      variable_effective_caller_id_number: '16672334455',
    })!;
    expect(event.fromE164).toBe('+16672334455');
  });

  it('reports a withheld caller id as null rather than inventing one', () => {
    const event = normalizeEslEvent({ ...BASE, 'Caller-Caller-ID-Number': 'anonymous' })!;
    expect(event.fromE164).toBeNull();
  });
});

describe('normalizeEslEvent — dialplan-supplied correlation', () => {
  it('passes through the intent id the browser INVITE carried', () => {
    const event = normalizeEslEvent({
      ...BASE,
      'Call-Direction': 'outbound',
      variable_softphone_intent_id: 'intent-abc',
    })!;
    expect(event.intentId).toBe('intent-abc');
    expect(event.direction).toBe('OUTBOUND');
  });

  it('passes through the device id FreeSWITCH originated to', () => {
    const event = normalizeEslEvent({ ...BASE, variable_softphone_device_id: 'device-xyz' })!;
    expect(event.deviceId).toBe('device-xyz');
  });

  it('reports leg role B when the bridge uuid is another channel', () => {
    const event = normalizeEslEvent({
      ...BASE,
      variable_bridge_uuid: 'other-leg-uuid',
    })!;
    expect(event.legRole).toBe('B');
  });

  it('reports leg role A when the bridge uuid is its own', () => {
    const event = normalizeEslEvent({
      ...BASE,
      variable_bridge_uuid: BASE['Unique-ID'],
    })!;
    expect(event.legRole).toBe('A');
  });

  it('omits the call direction on a B-leg, where Call-Direction is inverted', () => {
    const event = normalizeEslEvent({
      ...BASE,
      'Call-Direction': 'outbound',
      variable_bridge_uuid: 'other-leg-uuid',
    })!;
    expect(event.direction).toBeUndefined();
  });
});

describe('normalizeEslEvent — recordings', () => {
  it('emits a RECORD_STOP with a path and a duration in seconds', () => {
    const event = normalizeEslEvent({
      ...BASE,
      'Event-Name': 'RECORD_STOP',
      'Record-File-Path': '/var/lib/freeswitch/spool/recordings/abc.wav',
      'Record-Length': '65000',
    })!;
    expect(event.eventType).toBe('RECORD_STOP');
    expect(event.recordingPath).toBe('/var/lib/freeswitch/spool/recordings/abc.wav');
    expect(event.recordingDurationSeconds).toBe(65);
  });

  it('drops a RECORD_STOP with no file path, because there is nothing to collect', () => {
    expect(normalizeEslEvent({ ...BASE, 'Event-Name': 'RECORD_STOP' })).toBeNull();
  });
});

describe('normalizeEslEvent — raw payload whitelist', () => {
  it('does not forward arbitrary channel variables', () => {
    const event = normalizeEslEvent({
      ...BASE,
      variable_sip_password: 'super-secret',
      variable_sofia_profile: 'external',
      variable_absolute_codec_string: 'PCMU',
    })!;
    expect(JSON.stringify(event.raw)).not.toContain('super-secret');
    expect(event.raw).not.toHaveProperty('variable_sip_password');
    expect(event.raw).toHaveProperty('Event-Name');
  });
});

describe('epochToIso', () => {
  it('converts microseconds since the epoch', () => {
    expect(epochToIso('1767225600000000')).toBe('2026-01-01T00:00:00.000Z');
  });

  it('tolerates a seconds value', () => {
    expect(epochToIso('1767225600')).toBe('2026-01-01T00:00:00.000Z');
  });

  it('returns null for junk rather than an invalid date', () => {
    expect(epochToIso(undefined)).toBeNull();
    expect(epochToIso('not-a-number')).toBeNull();
    expect(epochToIso('0')).toBeNull();
  });
});
