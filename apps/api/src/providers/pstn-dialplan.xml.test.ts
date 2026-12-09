import { describe, expect, it } from 'vitest';

import {
  carrierNumber,
  inboundExtensionXml,
  notFoundDocument,
  outboundExtensionXml,
  safeCallerId,
  type InboundAuthorization,
  type OutboundAuthorization,
} from './pstn-dialplan.xml';

/**
 * The dialplan XML: the last place where a wrong value becomes a wrong phone call.
 *
 * Two properties are asserted throughout:
 *  - the gateway is derived from the provider, so a VoIP.ms call cannot egress
 *    through the Telnyx trunk (or vice versa);
 *  - any value that does not match a strict pattern produces `null` rather than
 *    being escaped into the document, because FreeSWITCH expands `${...}` inside
 *    `<action data>` and would execute what it found.
 */

const CALL_UUID = '5e7c1a2b-9d8e-4f60-8a1b-2c3d4e5f6a7b';
const INTENT_ID = '0b9f6a52-3c1d-4e8f-9a7b-1c2d3e4f5a6b';
const DEVICE_ID = 'device-0001';
const SIP_USER = `sp_${'A'.repeat(16)}`;

function outbound(overrides: Partial<OutboundAuthorization> = {}): OutboundAuthorization {
  return {
    provider: 'VOIPMS',
    callId: CALL_UUID,
    intentId: INTENT_ID,
    deviceId: DEVICE_ID,
    callerIdE164: '+13105550100',
    destinationE164: '+12125550199',
    domain: 'softphone.internal',
    maxCallMinutes: 60,
    record: false,
    ...overrides,
  };
}

function inbound(overrides: Partial<InboundAuthorization> = {}): InboundAuthorization {
  return {
    provider: 'TELNYX',
    callId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    providerCallId: CALL_UUID,
    callerIdE164: '+13105550100',
    calledDidE164: '+15304419961',
    sipUsernames: [SIP_USER],
    domain: 'softphone.internal',
    ringSeconds: 25,
    maxCallMinutes: 60,
    record: false,
    ...overrides,
  };
}

describe('outboundExtensionXml', () => {
  it('routes VoIP.ms through the VoIP.ms gateway and Telnyx through the Telnyx gateway', () => {
    const voipms = outboundExtensionXml(outbound({ provider: 'VOIPMS' }));
    const telnyx = outboundExtensionXml(outbound({ provider: 'TELNYX' }));

    expect(voipms).toContain('sofia/gateway/voipms_gateway/');
    expect(voipms).not.toContain('telnyx_gateway');

    expect(telnyx).toContain('sofia/gateway/telnyx_gateway/');
    expect(telnyx).not.toContain('voipms_gateway');
  });

  it('uses the authorized caller ID and never a header-supplied one', () => {
    const xml = outboundExtensionXml(outbound({ callerIdE164: '+15304419961' }));
    expect(xml).toContain('effective_caller_id_number=+15304419961');
    expect(xml).toContain('softphone_caller_id=+15304419961');
  });

  it('dials an 11-digit domestic form for VoIP.ms and E.164 for Telnyx', () => {
    expect(carrierNumber('VOIPMS', '+12125550199')).toBe('12125550199');
    expect(carrierNumber('TELNYX', '+12125550199')).toBe('+12125550199');
  });

  it('anchors the destination pattern to the authorized number only', () => {
    const xml = outboundExtensionXml(outbound({ destinationE164: '+12125550199' }));
    expect(xml).toContain('expression="^\\+?12125550199$"');
  });

  it('refuses to emit anything for an unsafe identifier or number', () => {
    expect(outboundExtensionXml(outbound({ intentId: 'short' }))).toBeNull();
    expect(outboundExtensionXml(outbound({ deviceId: 'has space' }))).toBeNull();
    expect(outboundExtensionXml(outbound({ callerIdE164: '13105550100' }))).toBeNull();
    expect(outboundExtensionXml(outbound({ destinationE164: '+1${exec}1' }))).toBeNull();
    // A `$` in a value must never become a FreeSWITCH expansion.
    expect(outboundExtensionXml(outbound({ deviceId: 'abc$(x)' }))).toBeNull();
  });
});

describe('inboundExtensionXml', () => {
  it('rings every supplied device in the carrier context for that provider', () => {
    const other = `sp_${'B'.repeat(16)}`;
    const xml = inboundExtensionXml(inbound({ sipUsernames: [SIP_USER, other] }));
    expect(xml).toContain('<context name="telnyx-carrier">');
    expect(xml).toContain(`user/${SIP_USER}@softphone.internal`);
    expect(xml).toContain(`user/${other}@softphone.internal`);
    expect(xml).toContain('pstn_provider=TELNYX');
  });

  it('uses the voipms-carrier context for VoIP.ms', () => {
    expect(inboundExtensionXml(inbound({ provider: 'VOIPMS' }))).toContain(
      '<context name="voipms-carrier">',
    );
  });

  it('refuses an empty device list, too many devices, or a bad username', () => {
    expect(inboundExtensionXml(inbound({ sipUsernames: [] }))).toBeNull();
    expect(
      inboundExtensionXml(inbound({ sipUsernames: Array.from({ length: 17 }, () => SIP_USER) })),
    ).toBeNull();
    expect(inboundExtensionXml(inbound({ sipUsernames: ['not-a-sip-user'] }))).toBeNull();
  });

  it('refuses an unsafe DID, call id or domain', () => {
    expect(inboundExtensionXml(inbound({ calledDidE164: '15304419961' }))).toBeNull();
    expect(inboundExtensionXml(inbound({ providerCallId: 'not-a-uuid' }))).toBeNull();
    expect(inboundExtensionXml(inbound({ domain: 'a<b' }))).toBeNull();
  });

  it('clamps ring and call-duration limits into a sane range', () => {
    const xml = inboundExtensionXml(inbound({ ringSeconds: 100_000, maxCallMinutes: 0 }));
    expect(xml).toContain('call_timeout=120');
    expect(xml).toContain('sched_hangup +1m ALLOTTED_TIMEOUT');
  });
});

describe('safeCallerId', () => {
  it('keeps a plausible number and anonymises anything else', () => {
    expect(safeCallerId('+1 (310) 555-0100')).toBe('+13105550100');
    expect(safeCallerId('anonymous')).toBe('anonymous');
    expect(safeCallerId('12')).toBe('anonymous');
    expect(safeCallerId(null)).toBe('anonymous');
  });
});

describe('notFoundDocument', () => {
  it('returns the result FreeSWITCH needs in order to fall through to the next binding', () => {
    const xml = notFoundDocument();
    expect(xml).toContain('<result status="not found"/>');
    expect(xml).toContain('<document type="freeswitch/xml">');
  });
});
