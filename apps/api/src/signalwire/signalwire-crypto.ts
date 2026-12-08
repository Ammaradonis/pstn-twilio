import { createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto';

/**
 * Pure crypto helpers for the SignalWire platform. Deliberately a separate copy of the
 * patterns the BulkVS softphone uses, so neither platform's credentials can be confused
 * with the other's: SignalWire SIP usernames start with `sw_`, BulkVS ones with `sp_`.
 */

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32(buffer: Buffer): string {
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

const USERNAME = /^sw_[A-Z2-7]{20}$/;

/** A random SIP username: not derived from the device or user id, so it leaks nothing. */
export function mintSignalwireSipUsername(): string {
  return `sw_${base32(randomBytes(13)).slice(0, 20)}`;
}

export function isSignalwireSipUsername(value: unknown): value is string {
  return typeof value === 'string' && USERNAME.test(value);
}

/** 256 bits, base64url: no characters that need quoting in XML, SIP or shell. */
export function mintSignalwireSipPassword(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * RFC 2617 A1 = MD5(username:realm:password). FreeSWITCH verifies a digest against it
 * (`<param name="a1-hash">`) without ever holding the password. MD5 is what SIP digest
 * mandates; the value is only useful inside this realm.
 */
export function signalwireDigestA1(username: string, realm: string, password: string): string {
  return createHash('md5').update(`${username}:${realm}:${password}`).digest('hex');
}

/**
 * Time-limited TURN credential in coturn's REST-API format (`use-auth-secret`):
 * username = "<unix expiry>:<opaque tag>", credential = base64(HMAC-SHA1(secret, username)).
 * The tag is a hash of the user id, so coturn's logs never carry a raw account id.
 */
export function signalwireTurnCredential(
  secret: string,
  userId: string,
  ttlSeconds: number,
  nowMs: number = Date.now(),
): { username: string; credential: string; expiresAt: Date } {
  const expiry = Math.floor(nowMs / 1000) + ttlSeconds;
  const tag = createHash('sha256').update(`signalwire-turn:${userId}`).digest('hex').slice(0, 16);
  const username = `${expiry}:sw-${tag}`;
  const credential = createHmac('sha1', secret).update(username).digest('base64');
  return { username, credential, expiresAt: new Date(expiry * 1000) };
}

/** Constant-time comparison that does not leak length either. */
export function signalwireSafeEqual(a: string, b: string): boolean {
  const left = createHash('sha256').update(a, 'utf8').digest();
  const right = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(left, right);
}

/** Masks all but the last four digits, for logs and owner diagnostics. */
export function maskSignalwireNumber(e164: string | null | undefined): string {
  if (!e164) return '';
  return e164.replace(/\d(?=\d{4})/g, '•');
}
