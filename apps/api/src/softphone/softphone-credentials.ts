import { createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto';

import { Injectable } from '@nestjs/common';

import { SoftphoneConfig } from './softphone.config';

/**
 * SIP credential minting for browser devices.
 *
 * A browser must hold a live SIP credential to register, so the credential's blast
 * radius is bounded instead of eliminated:
 *
 *   - 256 bits of entropy, base64url — not a memorable password.
 *   - One credential per device, never shared between devices.
 *   - A hard TTL (default 12 h) enforced by FreeSWITCH's directory lookup, so it
 *     stops working even if the API is unreachable when it expires.
 *   - Rotation revokes the previous credential in the same transaction.
 *   - Only an argon2id hash is stored. The plaintext exists in exactly one HTTP
 *     response and is never logged, cached or re-derivable.
 */

const USERNAME_PREFIX = 'sp_';
const USERNAME_RANDOM_BYTES = 12; // 96 bits -> 16 base32 chars

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** RFC 4648 base32, no padding — FreeSWITCH usernames must stay alphanumeric. */
export function base32Encode(buffer: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) output += BASE32[(value << (5 - bits)) & 31];
  return output;
}

/**
 * A SIP username. Random rather than derived from the device id: a username that
 * encodes the device id would let an attacker enumerate valid SIP users from a
 * leaked call log, and would make the username a stable cross-session identifier.
 */
export function mintSipUsername(): string {
  return USERNAME_PREFIX + base32Encode(randomBytes(USERNAME_RANDOM_BYTES)).slice(0, 20);
}

/**
 * A SIP password. base64url only: FreeSWITCH's directory XML and the digest
 * computation both handle it, but `+`, `/` and `=` invite quoting bugs in
 * intermediate configuration and in shell-based tooling.
 */
export function mintSipPassword(): string {
  return randomBytes(32).toString('base64url');
}

/** Usernames the API will accept as its own, so a bogus one is rejected early. */
export function isSoftphoneSipUsername(username: string): boolean {
  return /^sp_[A-Z2-7]{16,24}$/.test(username);
}

// ---------------------------------------------------------------------------
// Bridge request authentication
// ---------------------------------------------------------------------------

export interface BridgeSignatureParts {
  timestamp: number;
  nonce: string;
  bodySha256: string;
}

/**
 * The signed string. The body's *hash* is signed rather than the body, so the
 * signature can be verified before the JSON is parsed and a huge body cannot be
 * used to make verification expensive.
 */
export function bridgeSigningPayload(parts: BridgeSignatureParts): string {
  return `${parts.timestamp}.${parts.nonce}.${parts.bodySha256}`;
}

export function computeBridgeSignature(secret: string, parts: BridgeSignatureParts): string {
  return createHmac('sha256', secret).update(bridgeSigningPayload(parts)).digest('hex');
}

export function sha256Hex(body: string | Buffer): string {
  return createHash('sha256').update(body).digest('hex');
}

/** Constant-time comparison of two hex signatures of equal length. */
export function signaturesMatch(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length || left.length === 0) return false;
  return timingSafeEqual(left, right);
}

export type BridgeAuthResult =
  | { ok: true }
  | {
      ok: false;
      reason:
        | 'not-configured'
        | 'missing-headers'
        | 'bad-timestamp'
        | 'expired'
        | 'bad-signature'
        | 'body-mismatch';
    };

export const BRIDGE_MAX_SKEW_SECONDS = 300;

/**
 * Verifies a bridge request. Pure apart from the clock and the nonce store, and
 * deliberately ordered cheapest-first: headers, then timestamp, then signature,
 * and only then the body hash.
 */
export function verifyBridgeRequest(input: {
  secret: string | null;
  headers: {
    timestamp?: string;
    nonce?: string;
    signature?: string;
    bodySha256?: string;
  };
  rawBody: string | Buffer;
  nowMs?: number;
  maxSkewSeconds?: number;
}): BridgeAuthResult {
  if (!input.secret) return { ok: false, reason: 'not-configured' };

  const { timestamp, nonce, signature, bodySha256 } = input.headers;
  if (!timestamp || !nonce || !signature || !bodySha256) {
    return { ok: false, reason: 'missing-headers' };
  }

  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || !/^\d{1,12}$/.test(timestamp)) {
    return { ok: false, reason: 'bad-timestamp' };
  }

  const nowSec = Math.floor((input.nowMs ?? Date.now()) / 1000);
  const skew = Math.abs(nowSec - ts);
  if (skew > (input.maxSkewSeconds ?? BRIDGE_MAX_SKEW_SECONDS)) {
    return { ok: false, reason: 'expired' };
  }

  if (!/^[0-9a-fA-F]{16,128}$/.test(nonce)) return { ok: false, reason: 'missing-headers' };

  const expected = computeBridgeSignature(input.secret, { timestamp: ts, nonce, bodySha256 });
  if (!signaturesMatch(expected, signature)) return { ok: false, reason: 'bad-signature' };

  const actualBodyHash = sha256Hex(input.rawBody);
  if (!signaturesMatch(actualBodyHash, bodySha256)) return { ok: false, reason: 'body-mismatch' };

  return { ok: true };
}

@Injectable()
export class SoftphoneCredentialCrypto {
  constructor(private readonly config: SoftphoneConfig) {}

  mintUsername(): string {
    return mintSipUsername();
  }

  mintPassword(): string {
    return mintSipPassword();
  }

  /**
   * The RFC 2617 A1 value: `MD5(username ":" realm ":" password)`.
   *
   * This is what FreeSWITCH's directory needs in order to verify a SIP digest
   * without the media server ever holding the cleartext. It is deliberately not a
   * slow KDF: digest verification runs on every REGISTER and every INVITE, and the
   * A1 value is only useful against this realm.
   *
   * Consequences, stated rather than hidden: an attacker who reads this column can
   * impersonate the device *for this realm* until the credential expires. That is
   * why the TTL is short, the credential is per-device, and rotation is atomic.
   */
  a1Hash(username: string, realm: string, password: string): string {
    return createHash('md5').update(`${username}:${realm}:${password}`).digest('hex');
  }

  /** The credential TTL, clamped so a misconfiguration cannot mint a long-lived one. */
  get ttlSeconds(): number {
    const configured = this.config.env.credentialTtlSeconds;
    return Math.min(Math.max(configured, 300), 24 * 60 * 60);
  }
}
