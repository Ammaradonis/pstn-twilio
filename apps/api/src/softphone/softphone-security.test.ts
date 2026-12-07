import { createHmac } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  base32Encode,
  BRIDGE_MAX_SKEW_SECONDS,
  bridgeSigningPayload,
  computeBridgeSignature,
  isSoftphoneSipUsername,
  mintSipPassword,
  mintSipUsername,
  sha256Hex,
  signaturesMatch,
  verifyBridgeRequest,
} from './softphone-credentials';
import { buildTurnCredential } from './softphone-turn.service';

describe('TURN credentials (coturn use-auth-secret scheme)', () => {
  // Fixed vector: the username must be "<unix-expiry>:<id>" and the credential
  // must be base64(HMAC-SHA1(secret, username)). A test with a fixed secret and
  // clock is the only way to catch a format change, and a format change means
  // every browser silently loses its relay.
  const SECRET = 'test-turn-secret-not-a-real-one';
  const NOW = 1_767_225_600_000; // 2026-01-01T00:00:00Z

  it('encodes the expiry as the first colon-separated field', () => {
    const cred = buildTurnCredential(SECRET, 'device-abc', 3600, NOW);
    const expectedExpiry = Math.floor(NOW / 1000) + 3600;
    expect(cred.username).toBe(`${expectedExpiry}:device-abc`);
    expect(cred.expiresAt).toBe(expectedExpiry);
  });

  it('matches a precomputed HMAC for a fixed input', () => {
    const cred = buildTurnCredential(SECRET, 'device-abc', 3600, NOW);
    const username = `${Math.floor(NOW / 1000) + 3600}:device-abc`;
    // Independently derived in the test, not by calling the implementation again.
    const expected = createHmac('sha1', SECRET).update(username).digest('base64');
    expect(cred.credential).toBe(expected);
    expect(cred.credential).toMatch(/^[A-Za-z0-9+/=]{20,}$/);
  });

  it('produces a different credential per device and per window', () => {
    const a = buildTurnCredential(SECRET, 'device-a', 3600, NOW);
    const b = buildTurnCredential(SECRET, 'device-b', 3600, NOW);
    const later = buildTurnCredential(SECRET, 'device-a', 3600, NOW + 1000);
    expect(a.credential).not.toBe(b.credential);
    expect(a.credential).not.toBe(later.credential);
  });

  it('strips characters that would break the colon-delimited format', () => {
    const cred = buildTurnCredential(SECRET, 'dev:ice/with:colons', 60, NOW);
    expect(cred.username.split(':')).toHaveLength(2);
    expect(cred.username).toMatch(/^\d+:[A-Za-z0-9_-]+$/);
  });

  it('never issues a zero or negative TTL', () => {
    const cred = buildTurnCredential(SECRET, 'x', 0, NOW);
    expect(cred.ttlSeconds).toBe(1);
    expect(cred.expiresAt).toBeGreaterThan(Math.floor(NOW / 1000));
  });
});

describe('SIP credential minting', () => {
  it('produces usernames the API recognises and FreeSWITCH accepts', () => {
    for (let i = 0; i < 50; i += 1) {
      const username = mintSipUsername();
      expect(isSoftphoneSipUsername(username)).toBe(true);
      expect(username).toMatch(/^[A-Za-z0-9_]+$/);
      expect(username.length).toBeGreaterThan(16);
    }
  });

  it('never repeats a username across many mints', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 2000; i += 1) seen.add(mintSipUsername());
    expect(seen.size).toBe(2000);
  });

  it('rejects usernames that could be an attempt at enumeration or injection', () => {
    for (const bad of ['sp_', 'sp_abc', 'user_123', 'sp_ABC<script>', 'sp_AAAAAAAAAAAAAAAA1', '']) {
      expect(isSoftphoneSipUsername(bad)).toBe(false);
    }
  });

  it('mints a password with 256 bits of entropy and no characters that need quoting', () => {
    const password = mintSipPassword();
    // 32 bytes base64url is 43 characters.
    expect(password).toHaveLength(43);
    expect(password).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(mintSipPassword()).not.toBe(password);
  });

  it('encodes base32 without padding', () => {
    expect(base32Encode(Buffer.from('abc'))).toBe('MFRGG');
    expect(base32Encode(Buffer.from(''))).toBe('');
  });
});

describe('bridge request authentication', () => {
  const SECRET = 'bridge-secret-for-tests-only-0123456789';
  const NOW = 1_767_225_600_000;
  const nowSec = Math.floor(NOW / 1000);

  function signed(
    body: string,
    overrides: Partial<{ timestamp: number; nonce: string; bodySha256: string }> = {},
  ) {
    const parts = {
      timestamp: overrides.timestamp ?? nowSec,
      nonce: overrides.nonce ?? 'a1b2c3d4e5f60718',
      bodySha256: overrides.bodySha256 ?? sha256Hex(body),
    };
    return {
      timestamp: String(parts.timestamp),
      nonce: parts.nonce,
      bodySha256: parts.bodySha256,
      signature: computeBridgeSignature(SECRET, parts),
    };
  }

  it('accepts a correctly signed request', () => {
    const body = JSON.stringify({ events: [] });
    const result = verifyBridgeRequest({
      secret: SECRET,
      headers: signed(body),
      rawBody: body,
      nowMs: NOW,
    });
    expect(result).toEqual({ ok: true });
  });

  it('refuses when the shared secret is not configured', () => {
    const result = verifyBridgeRequest({
      secret: null,
      headers: signed('{}'),
      rawBody: '{}',
      nowMs: NOW,
    });
    expect(result).toEqual({ ok: false, reason: 'not-configured' });
  });

  it('refuses a missing header', () => {
    const headers = signed('{}');
    delete (headers as { signature?: string }).signature;
    const result = verifyBridgeRequest({ secret: SECRET, headers, rawBody: '{}', nowMs: NOW });
    expect(result).toEqual({ ok: false, reason: 'missing-headers' });
  });

  it('refuses a replayed timestamp outside the skew window', () => {
    const body = '{}';
    const stale = signed(body, { timestamp: nowSec - BRIDGE_MAX_SKEW_SECONDS - 1 });
    const result = verifyBridgeRequest({
      secret: SECRET,
      headers: stale,
      rawBody: body,
      nowMs: NOW,
    });
    expect(result).toEqual({ ok: false, reason: 'expired' });
  });

  it('accepts a timestamp inside the skew window', () => {
    const body = '{}';
    const fresh = signed(body, { timestamp: nowSec - BRIDGE_MAX_SKEW_SECONDS + 1 });
    expect(
      verifyBridgeRequest({ secret: SECRET, headers: fresh, rawBody: body, nowMs: NOW }).ok,
    ).toBe(true);
  });

  it('refuses a body that does not match the signed hash', () => {
    const body = '{"events":[]}';
    const headers = signed(body);
    const tampered = '{"events":[{"forged":true}]}';
    const result = verifyBridgeRequest({ secret: SECRET, headers, rawBody: tampered, nowMs: NOW });
    expect(result).toEqual({ ok: false, reason: 'body-mismatch' });
  });

  it('refuses a signature made with a different secret', () => {
    const body = '{}';
    const parts = { timestamp: nowSec, nonce: 'a1b2c3d4e5f60718', bodySha256: sha256Hex(body) };
    const headers = {
      ...parts,
      timestamp: String(parts.timestamp),
      signature: computeBridgeSignature('a-different-secret', parts),
    };
    const result = verifyBridgeRequest({ secret: SECRET, headers, rawBody: body, nowMs: NOW });
    expect(result).toEqual({ ok: false, reason: 'bad-signature' });
  });

  it('refuses a malformed timestamp rather than coercing it', () => {
    const body = '{}';
    const headers = { ...signed(body), timestamp: 'not-a-number' };
    expect(verifyBridgeRequest({ secret: SECRET, headers, rawBody: body, nowMs: NOW })).toEqual({
      ok: false,
      reason: 'bad-timestamp',
    });
  });

  it('refuses a nonce that is not hex', () => {
    const body = '{}';
    const headers = { ...signed(body), nonce: 'zzzz' };
    expect(verifyBridgeRequest({ secret: SECRET, headers, rawBody: body, nowMs: NOW })).toEqual({
      ok: false,
      reason: 'missing-headers',
    });
  });

  it('signs a payload that binds timestamp, nonce and body hash together', () => {
    expect(bridgeSigningPayload({ timestamp: 1, nonce: 'ab', bodySha256: 'cd' })).toBe('1.ab.cd');
  });

  it('compares signatures in constant time and rejects length mismatch', () => {
    expect(signaturesMatch('abcd', 'abcd')).toBe(true);
    expect(signaturesMatch('abcd', 'abce')).toBe(false);
    expect(signaturesMatch('abcd', 'abcde')).toBe(false);
    expect(signaturesMatch('', '')).toBe(false);
  });
});
