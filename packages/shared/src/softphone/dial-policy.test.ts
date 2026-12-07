import { describe, expect, it } from 'vitest';

import {
  checkDestination,
  nanpaNationalNumber,
  normalizeDestinationInput,
  permittedDestinationE164,
} from './dial-policy';

describe('softphone dial policy — accepted destinations', () => {
  it.each([
    ['+12125550199', '+12125550199'],
    ['+1 (212) 555-0199', '+12125550199'],
    ['2125550199', '+12125550199'],
    ['12125550199', '+12125550199'],
    ['1-212-555-0199', '+12125550199'],
    ['tel:+12125550199', '+12125550199'],
    ['+18005551212', '+18005551212'],
    ['+14165550123', '+14165550123'],
    ['4165550123', '+14165550123'],
  ])('accepts %s as %s', (input, expected) => {
    const check = checkDestination(input);
    expect(check.allowed).toBe(true);
    expect(check.normalized).toBe(expected);
    expect(check.destinationClass).toBe('nanpa');
    expect(check.reason).toBeNull();
  });

  it('accepts US and Canada as the only two regions', () => {
    expect(checkDestination('+12125550199').allowed).toBe(true);
    expect(checkDestination('+16045550101').allowed).toBe(true);
  });
});

describe('softphone dial policy — emergency is refused first', () => {
  // The order of these matters: this must hold for every spelling, including
  // ones that would otherwise normalise to something dialable.
  it.each([
    '911',
    '9 1 1',
    '1911',
    '+1911',
    '922',
    '933',
    '112',
    '+112',
    '+43112',
    '110',
    '122',
    '133',
    '144',
    '999',
    '000',
    '111',
  ])('refuses %s as emergency', (input) => {
    const check = checkDestination(input);
    expect(check.allowed).toBe(false);
    expect(check.reason).toBe('emergency_not_supported');
    expect(check.destinationClass).toBe('emergency');
    expect(check.message).toMatch(/Emergency calling is not available/i);
  });

  it('does not route 911 through the NANPA path even when prefixed', () => {
    for (const input of ['+1911', '911', '1 911', '+1-911']) {
      expect(checkDestination(input).allowed).toBe(false);
    }
  });
});

describe('softphone dial policy — international is refused, never rewritten', () => {
  it.each([
    ['+4312345678', 'unsupported_destination_country'], // Austria
    ['+442045726501', 'unsupported_destination_country'], // UK (a real Twilio line in this repo)
    ['+4915112345678', 'unsupported_destination_country'], // Germany
    ['+61412345678', 'unsupported_destination_country'], // Australia
    ['004312345678', 'unsupported_destination_country'], // international prefix, not NANPA
    ['+8612345678901', 'unsupported_destination_country'], // China
  ])('refuses %s with %s', (input, reason) => {
    const check = checkDestination(input);
    expect(check.allowed).toBe(false);
    expect(check.reason).toBe(reason);
  });

  it('never rewrites an Austrian number into a North American one', () => {
    const check = checkDestination('+4312345678');
    expect(check.normalized).toBe('+4312345678');
    expect(check.normalized).not.toMatch(/^\+1/);
  });

  it('reads a bare 10-digit number as NANPA, because NANPA is the only plan', () => {
    // '4312345678' is 431 (Manitoba) — a real area code. A NANPA-only dialler
    // must read an unprefixed 10-digit string as NANPA; the portal shows the
    // resulting +1 form before dialling so the reading is never silent.
    const check = checkDestination('4312345678');
    expect(check.allowed).toBe(true);
    expect(check.normalized).toBe('+14312345678');
  });
});

describe('softphone dial policy — NANPA territories outside US/CA', () => {
  it.each(['+18761234567', '+18091234567', '+17871234567'])(
    'refuses %s as carrier_unsupported (NANPA but not US/CA)',
    (input) => {
      const check = checkDestination(input);
      expect(check.allowed).toBe(false);
      expect(check.reason).toBe('carrier_unsupported');
    },
  );
});

describe('softphone dial policy — premium rate', () => {
  it.each(['+19005551212', '9005551212', '19005551212'])('blocks 900 number %s', (input) => {
    const check = checkDestination(input);
    expect(check.allowed).toBe(false);
    expect(check.reason).toBe('premium_rate_blocked');
    expect(check.destinationClass).toBe('premium');
  });

  it('does not confuse a valid 9xx-free NANPA number with premium', () => {
    expect(checkDestination('+12905551212').allowed).toBe(false); // 290 invalid NXX
    expect(checkDestination('+19175550199').allowed).toBe(true);
  });
});

describe('softphone dial policy — junk input', () => {
  it.each(['', '   ', 'hello', '++', 'not a number'])('refuses %j', (input) => {
    const check = checkDestination(input);
    expect(check.allowed).toBe(false);
    expect(['empty', 'unparseable']).toContain(check.reason);
  });

  it('refuses invalid NANPA numbers', () => {
    // Exchange code starting with 1 is not assignable in NANPA.
    const check = checkDestination('2121550199');
    expect(check.allowed).toBe(false);
    expect(check.reason).toBe('invalid_nanpa');
  });
});

describe('softphone dial policy — helpers', () => {
  it('strips tel:, sip: and separators but keeps a leading plus', () => {
    expect(normalizeDestinationInput('tel:+1 212-555-0199')).toBe('+12125550199');
    expect(normalizeDestinationInput('sip:12125550199@softphone.internal')).toBe('12125550199');
  });

  it('returns null for an empty destination', () => {
    expect(normalizeDestinationInput('')).toBeNull();
    expect(normalizeDestinationInput('   ')).toBeNull();
  });

  it('permittedDestinationE164 only returns permitted numbers', () => {
    expect(permittedDestinationE164('+12125550199')).toBe('+12125550199');
    expect(permittedDestinationE164('+4312345678')).toBeNull();
    expect(permittedDestinationE164('911')).toBeNull();
  });

  it('derives the national number for the carrier RURI', () => {
    expect(nanpaNationalNumber('+12125550199')).toBe('2125550199');
    expect(nanpaNationalNumber('+4312345678')).toBeNull();
    expect(nanpaNationalNumber('911')).toBeNull();
  });
});

describe('softphone dial policy — no generic catch-all pattern', () => {
  it('does not accept an arbitrary digit string', () => {
    // The brief forbids ^(\d+)$ anywhere in the path. These would all match it.
    for (const input of ['1', '12', '1234567890123456', '0123456789', '12345']) {
      expect(checkDestination(input).allowed).toBe(false);
    }
  });

  it('validates NANPA format but defers area-code assignment to the carrier', () => {
    // libphonenumber validates the NANPA shape, not which codes are assigned.
    // 999 is well-formed, so it is forwarded and the carrier's SIP response is
    // reported verbatim rather than being pre-emptively guessed at.
    expect(checkDestination('9999999999').allowed).toBe(true);
    expect(checkDestination('9999999999').normalized).toBe('+19999999999');
  });
});
