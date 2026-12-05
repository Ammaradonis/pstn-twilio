import { CallDirection, CallStatus, type Prisma } from '@prisma/client';
import { describe, expect, it } from 'vitest';

import { callOutcomeCodes, mapCall } from './calls.mapper';

function row(rawPayload: Prisma.JsonValue) {
  return {
    id: 'c1',
    phoneNumberId: 'pn1',
    twilioCallSid: 'CA1',
    parentCallSid: null,
    direction: CallDirection.OUTBOUND,
    fromE164: '+18776524532',
    toE164: '+13035550123',
    selectedCallerId: '+18776524532',
    destinationE164: '+13035550123',
    browserIdentity: null,
    status: CallStatus.BUSY,
    durationSeconds: 0,
    price: null,
    priceUnit: null,
    rawPayload,
    startedAt: new Date('2026-12-05T19:00:00Z'),
    answeredAt: null,
    endedAt: new Date('2026-12-05T19:00:02Z'),
    handledBy: null,
    createdAt: new Date('2026-12-05T19:00:00Z'),
    updatedAt: new Date('2026-12-05T19:00:02Z'),
  };
}

describe('call outcomes', () => {
  it('reads the destination SIP code and Twilio error code from the payload', () => {
    const call = mapCall(row({ CallSid: 'CA1', CallStatus: 'busy', SipResponseCode: '603' }));
    expect(call.sipResponseCode).toBe(603);
    expect(call.errorCode).toBeNull();

    const failed = mapCall(
      row({ CallStatus: 'failed', SipResponseCode: '404', ErrorCode: '13224' }),
    );
    expect(failed.sipResponseCode).toBe(404);
    expect(failed.errorCode).toBe('13224');
  });

  it('treats an empty or missing SIP code as unknown, not as zero', () => {
    expect(callOutcomeCodes({ SipResponseCode: '' })).toEqual({
      sipResponseCode: null,
      errorCode: null,
    });
    expect(callOutcomeCodes(null)).toEqual({ sipResponseCode: null, errorCode: null });
    expect(callOutcomeCodes({ SipResponseCode: '486' })).toEqual({
      sipResponseCode: 486,
      errorCode: null,
    });
  });
});
