import { createHmac } from 'crypto';

import { describe, expect, it } from 'vitest';

import {
  isSignalwireSipUsername,
  maskSignalwireNumber,
  mintSignalwireSipPassword,
  mintSignalwireSipUsername,
  signalwireDigestA1,
  signalwireSafeEqual,
  signalwireTurnCredential,
} from './signalwire-crypto';

describe('SignalWire credential helpers', () => {
  it("computes the RFC 2617 A1 hash (the RFC's own example)", () => {
    expect(signalwireDigestA1('Mufasa', 'testrealm@host.com', 'Circle Of Life')).toBe(
      '939e7578ed9e3c518a452acee763bce9',
    );
  });

  it('mints random sw_ usernames that cannot be confused with BulkVS sp_ ones', () => {
    const names = new Set(Array.from({ length: 200 }, () => mintSignalwireSipUsername()));
    expect(names.size).toBe(200);
    for (const name of names) {
      expect(isSignalwireSipUsername(name)).toBe(true);
      expect(name.startsWith('sw_')).toBe(true);
    }
    expect(isSignalwireSipUsername('sp_ABCDEFGHIJKLMNOPQRST')).toBe(false);
    expect(isSignalwireSipUsername('sw_abc')).toBe(false);
    expect(isSignalwireSipUsername('sw_ABCDEFGHIJKLMNOPQRS"')).toBe(false);
  });

  it('mints 256-bit passwords with no characters that need quoting', () => {
    const password = mintSignalwireSipPassword();
    expect(password).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(mintSignalwireSipPassword()).not.toBe(password);
  });

  it('issues coturn REST-API credentials that verify with the shared secret and expire', () => {
    const secret = 's'.repeat(40);
    const now = Date.UTC(2026, 11, 8, 12, 0, 0);
    const turn = signalwireTurnCredential(secret, 'user-123', 3600, now);
    const [expiry, tag] = turn.username.split(':');
    expect(Number(expiry)).toBe(now / 1000 + 3600);
    expect(tag).toMatch(/^sw-[0-9a-f]{16}$/);
    expect(turn.username).not.toContain('user-123');
    expect(turn.credential).toBe(createHmac('sha1', secret).update(turn.username).digest('base64'));
    expect(turn.expiresAt.getTime()).toBe(now + 3_600_000);
  });

  it('compares secrets in constant time without length shortcuts', () => {
    expect(signalwireSafeEqual('abc', 'abc')).toBe(true);
    expect(signalwireSafeEqual('abc', 'abd')).toBe(false);
    expect(signalwireSafeEqual('abc', 'abcd')).toBe(false);
  });

  it('masks all but the last four digits', () => {
    expect(maskSignalwireNumber('+13125550123')).toBe('+•••••••0123');
    expect(maskSignalwireNumber(null)).toBe('');
  });
});
