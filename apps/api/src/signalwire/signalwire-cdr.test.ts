import { describe, expect, it } from 'vitest';

import { parseSignalwireCdr } from './signalwire-cdr';

const A = '0b9a6c1e-0d3e-4f5a-9d77-1c2b3a4d5e6f';
const B = '7f6e5d4c-3b2a-4190-8a7b-6c5d4e3f2a1b';
const CALL = '11111111-1111-4111-8111-111111111111';

function aLeg(extra: Record<string, string> = {}) {
  return {
    channel_data: { direction: 'inbound' },
    variables: {
      uuid: A,
      direction: 'inbound',
      signalwire_call_id: CALL,
      start_epoch: '1765195200',
      progress_media_epoch: '1765195202',
      answer_epoch: '1765195205',
      end_epoch: '1765195265',
      duration: '65',
      billsec: '60',
      hangup_cause: 'NORMAL_CLEARING',
      sip_hangup_disposition: 'recv_bye',
      read_codec: 'opus',
      ...extra,
    },
  };
}

describe('mod_json_cdr parsing', () => {
  it('reads an answered A leg', () => {
    const cdr = parseSignalwireCdr(aLeg())!;
    expect(cdr.leg).toBe('A');
    expect(cdr.uuid).toBe(A);
    expect(cdr.callId).toBe(CALL);
    expect(cdr.answered).toBe(true);
    expect(cdr.billsec).toBe(60);
    expect(cdr.answeredAt?.toISOString()).toBe('2025-12-08T12:00:05.000Z');
    expect(cdr.progressMediaAt).not.toBeNull();
    expect(cdr.hangupCause).toBe('NORMAL_CLEARING');
    expect(cdr.codec).toBe('opus');
  });

  it('reads the carrier failure code from the bridged leg', () => {
    const cdr = parseSignalwireCdr({
      variables: {
        uuid: B,
        direction: 'outbound',
        originating_leg_uuid: A,
        sip_invite_failure_status: '486',
        sip_invite_failure_phrase: 'Busy Here',
        hangup_cause: 'USER_BUSY',
        billsec: '0',
        read_codec: 'PCMU',
        sip_gateway_name: 'sw_verified_main',
      },
    })!;
    expect(cdr.leg).toBe('B');
    expect(cdr.aLegUuid).toBe(A);
    expect(cdr.sipCode).toBe(486);
    expect(cdr.sipReason).toBe('Busy Here');
    expect(cdr.answered).toBe(false);
    expect(cdr.gatewayName).toBe('sw_verified_main');
  });

  it('accepts the form-encoded (cdr=…) and URL-encoded-value variants', () => {
    const encoded = aLeg({
      hangup_cause: 'NORMAL%5FCLEARING',
      sip_invite_failure_phrase: 'Not%20Found',
    });
    const viaForm = parseSignalwireCdr({ cdr: JSON.stringify(encoded) })!;
    expect(viaForm.uuid).toBe(A);
    expect(viaForm.hangupCause).toBe('NORMAL_CLEARING');
    expect(viaForm.sipReason).toBe('Not Found');
    expect(parseSignalwireCdr(JSON.stringify(aLeg()))?.uuid).toBe(A);
  });

  it('takes the last bridge SIP code for an unanswered A leg', () => {
    const cdr = parseSignalwireCdr(
      aLeg({
        answer_epoch: '0',
        billsec: '0',
        last_bridge_proto_specific_hangup_cause: 'sip:404',
        hangup_cause: 'UNALLOCATED_NUMBER',
      }),
    )!;
    expect(cdr.answered).toBe(false);
    expect(cdr.sipCode).toBe(404);
  });

  it('rejects bodies that are not CDRs', () => {
    expect(parseSignalwireCdr(null)).toBeNull();
    expect(parseSignalwireCdr('not json')).toBeNull();
    expect(parseSignalwireCdr({ variables: { uuid: 'not-a-uuid' } })).toBeNull();
    expect(parseSignalwireCdr({ foo: 'bar' })).toBeNull();
  });
});
