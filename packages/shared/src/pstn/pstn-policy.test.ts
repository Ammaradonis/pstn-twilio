import { describe, expect, it } from 'vitest';

import { normalizePstnDestination, pstnConversationKey, pstnE164 } from './dial-policy';

/**
 * The destination policy for the two new carriers.
 *
 * The tests that matter are the refusals: an allowed call is easy, and a policy
 * that only proves it allows things is a policy that permits an emergency call by
 * accident.
 */

describe('normalizePstnDestination', () => {
  it('accepts a bare 10-digit NANPA number as +1', () => {
    const result = normalizePstnDestination('(530) 441-9961');
    expect(result.allowed).toBe(true);
    expect(result.normalized).toBe('+15304419961');
    expect(result.destinationClass).toBe('nanpa');
  });

  it('accepts a leading 1 and a leading +1', () => {
    expect(normalizePstnDestination('1 530 441 9961').normalized).toBe('+15304419961');
    expect(normalizePstnDestination('+1 530 441 9961').normalized).toBe('+15304419961');
  });

  it('refuses every emergency form before any other rule', () => {
    for (const raw of ['911', '112', '999', '933', '+1 911', '+43 112', '(911)']) {
      const result = normalizePstnDestination(raw);
      expect(result.allowed, raw).toBe(false);
      expect(result.reason, raw).toBe('emergency_not_supported');
      expect(result.destinationClass, raw).toBe('emergency');
    }
  });

  it('refuses NANPA premium-rate numbers', () => {
    const result = normalizePstnDestination('1-900-555-0199');
    expect(result.allowed).toBe(false);
    expect(result.reason).toBe('premium_rate_blocked');
    expect(result.destinationClass).toBe('premium');
  });

  it('refuses an invalid NANPA number (exchange cannot start with 1)', () => {
    const result = normalizePstnDestination('530 141 9961');
    expect(result.allowed).toBe(false);
    expect(result.reason).toBe('invalid_nanpa');
  });

  it('refuses international by default even when the country is permitted', () => {
    const result = normalizePstnDestination('+43 677 63974041');
    expect(result.allowed).toBe(false);
    expect(result.reason).toBe('international_not_enabled');
    expect(result.destinationClass).toBe('international');
  });

  it('accepts international only when explicitly enabled and the country is permitted', () => {
    const allowed = normalizePstnDestination('+43 677 63974041', { allowInternational: true });
    expect(allowed.allowed).toBe(true);
    expect(allowed.normalized).toBe('+4367763974041');

    const refused = normalizePstnDestination('+86 10 1234 5678', { allowInternational: true });
    expect(refused.allowed).toBe(false);
    expect(refused.reason).toBe('country_not_permitted');
  });

  it('refuses a national-trunk prefix rather than guessing a country', () => {
    const result = normalizePstnDestination('0677 63974041', { allowInternational: true });
    expect(result.allowed).toBe(false);
    expect(result.reason).toBe('international_not_enabled');
  });

  it('refuses tones, empty input and absurd lengths with distinct reasons', () => {
    expect(normalizePstnDestination('*67').reason).toBe('not_a_number');
    expect(normalizePstnDestination('   ').reason).toBe('empty');
    expect(normalizePstnDestination('12345').reason).toBe('too_short');
    expect(normalizePstnDestination('1234567890123456').reason).toBe('too_long');
  });
});

describe('pstnE164', () => {
  it('normalises for storage and returns null for a refusal', () => {
    expect(pstnE164('+1 (530) 441-9961')).toBe('+15304419961');
    expect(pstnE164('911')).toBeNull();
    expect(pstnE164(null)).toBeNull();
  });
});

describe('pstnConversationKey', () => {
  it('is stable regardless of which side is the sender', () => {
    const a = pstnConversationKey('VOIPMS', '+15304419961', '+13105550100');
    const b = pstnConversationKey('voipms', '+13105550100', '+15304419961');
    expect(a).toBe(b);
    expect(a).toBe('VOIPMS|+13105550100|+15304419961');
  });

  it('never collides across providers', () => {
    const voipms = pstnConversationKey('VOIPMS', '+15304419961', '+13105550100');
    const telnyx = pstnConversationKey('TELNYX', '+15304419961', '+13105550100');
    expect(voipms).not.toBe(telnyx);
  });
});
