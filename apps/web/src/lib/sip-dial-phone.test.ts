import { describe, expect, it } from 'vitest';

import { isLiveConnection, toDialConnectionState } from './sip-dial-phone';

describe('toDialConnectionState', () => {
  it('maps an outbound SIP call onto the five states of the Dial page', () => {
    expect(toDialConnectionState('none', null)).toBe('idle');
    expect(toDialConnectionState('setting-up', 'OUTBOUND')).toBe('pending');
    expect(toDialConnectionState('ringing', 'OUTBOUND')).toBe('ringing');
    expect(toDialConnectionState('connected', 'OUTBOUND')).toBe('open');
    expect(toDialConnectionState('ended', 'OUTBOUND')).toBe('closed');
  });

  it('leaves a ringing incoming call to the shell (Answer/Decline), then takes it once answered', () => {
    expect(toDialConnectionState('ringing', 'INBOUND')).toBe('idle');
    expect(isLiveConnection(toDialConnectionState('ringing', 'INBOUND'))).toBe(false);
    expect(toDialConnectionState('connected', 'INBOUND')).toBe('open');
  });
});
