import { describe, expect, it } from 'vitest';

import { checkSignalwireDestination, signalwireDestinationE164 } from './dial-policy';

describe('checkSignalwireDestination — accepted NANPA forms', () => {
  it.each([
    ['2125550123', '+12125550123'],
    ['(212) 555-0123', '+12125550123'],
    ['212.555.0123', '+12125550123'],
    ['1 212 555 0123', '+12125550123'],
    ['+1 212 555 0123', '+12125550123'],
    ['tel:+12125550123', '+12125550123'],
    ['+1 416 555 0123', '+14165550123'], // Toronto, CA
    ['+1 800 555 0199', '+18005550199'], // toll-free
  ])('%s → %s', (input, e164) => {
    const check = checkSignalwireDestination(input);
    expect(check.allowed).toBe(true);
    expect(check.normalized).toBe(e164);
    expect(check.destinationClass).toBe('nanpa');
  });
});

describe('checkSignalwireDestination — emergency is refused before anything else', () => {
  it.each([
    '911',
    '+1911',
    '1911',
    '933',
    '922',
    '112',
    '+43112',
    '0112',
    '999',
    '000',
    '144',
    '+1 911 555 0123',
    '+1 212 911 0123',
  ])('%s is refused as emergency', (input) => {
    const check = checkSignalwireDestination(input);
    expect(check.allowed).toBe(false);
    expect(check.reason).toBe('emergency_blocked');
    expect(check.destinationClass).toBe('emergency');
  });
});

describe('checkSignalwireDestination — fraud-prone and non-routable destinations', () => {
  it.each([
    ['+1 900 555 0123', 'premium_rate_blocked'],
    ['19765550123', 'premium_rate_blocked'],
    ['+1 212 976 0123', 'premium_rate_blocked'],
    ['411', 'service_code_blocked'],
    ['611', 'service_code_blocked'],
    ['*67 212 555 0123', 'service_code_blocked'],
    ['#31#2125550123', 'service_code_blocked'],
    ['+1 500 555 0123', 'service_code_blocked'],
    ['+1 700 555 0123', 'service_code_blocked'],
    ['+1 456 555 0123', 'service_code_blocked'],
    ['12345', 'short_code_blocked'],
    ['898211', 'short_code_blocked'],
    ['+44 20 7946 0958', 'international_blocked'],
    ['+881 6 1234 5678', 'international_blocked'], // satellite
    ['+882 1234 5678', 'international_blocked'],
    ['011 44 20 7946 0958', 'international_blocked'],
    ['00442079460958', 'international_blocked'],
    ['442079460958', 'international_blocked'],
    ['+2125550123', 'international_blocked'], // missing 1 → +212 is Morocco
    ['+1 876 555 0123', 'nanpa_territory_blocked'], // Jamaica
    ['+1 809 555 0123', 'nanpa_territory_blocked'], // Dominican Republic
    ['+1 473 555 0123', 'nanpa_territory_blocked'], // Grenada
    ['+1 787 555 0123', 'nanpa_territory_blocked'], // Puerto Rico
    ['+1 671 555 0123', 'nanpa_territory_blocked'], // Guam
    ['sip:+12125550123@evil.example', 'sip_uri_not_allowed'],
    ['12125550123@gw', 'sip_uri_not_allowed'],
    ['sips:alice@example.com', 'sip_uri_not_allowed'],
    ['+1 212 555 0123;user=phone', 'sip_uri_not_allowed'],
    ['1-800-FLOWERS', 'unparseable'],
    ['', 'empty'],
    ['   ', 'empty'],
    ['+1 112 555 0123', 'invalid_nanpa'], // an NPA cannot start with 1
    ['+1 012 555 0123', 'invalid_nanpa'],
    ['+1 212 055 0123', 'invalid_nanpa'],
    ['+1 211 555 0123', 'invalid_nanpa'],
    ['5550123', 'invalid_nanpa'],
  ])('%s → %s', (input, reason) => {
    const check = checkSignalwireDestination(input);
    expect(check.allowed).toBe(false);
    expect(check.reason).toBe(reason);
  });

  it('never accepts a non-string', () => {
    expect(checkSignalwireDestination(undefined).allowed).toBe(false);
    expect(checkSignalwireDestination(12125550123).allowed).toBe(false);
    expect(checkSignalwireDestination({ toString: () => '2125550123' }).allowed).toBe(false);
  });

  it('refuses absurdly long input without parsing it', () => {
    expect(checkSignalwireDestination('2'.repeat(500)).reason).toBe('unparseable');
  });

  it('only ever returns NANPA E.164 from the server helper', () => {
    expect(signalwireDestinationE164('212-555-0123')).toBe('+12125550123');
    expect(signalwireDestinationE164('+44 20 7946 0958')).toBeNull();
    expect(signalwireDestinationE164('911')).toBeNull();
  });
});
