import { parsePhoneNumberFromString } from 'libphonenumber-js/max';

import { normalizeDialablePhoneNumber } from '../phone';

import type { SoftphoneDialCheckDto, SoftphoneDialReason } from './index';

/**
 * The destination policy for the FreeSWITCH + BulkVS platform.
 *
 * This module is deliberately pure: no Nest DI, no database, no network. That is
 * what makes it exhaustively unit-testable, which matters because it is the first
 * of three independent layers that keep this platform NANPA-only (see
 * `docs/softphone/01-ARCHITECTURE.md` AD-3). The second layer is the FreeSWITCH
 * dialplan, which repeats the same rule; the third is the BulkVS account.
 *
 * Ordering is a security property, not a style choice: emergency and premium-rate
 * classification happen BEFORE any normalisation or country logic, so no future
 * edit to the NANPA path can make `911` routable.
 */

/** Emergency numbers. These are refused, never routed — see AD-4. */
const EMERGENCY_DESTINATIONS = new Set([
  '911', // NANPA
  '922', // BulkVS E911 database-verification test destination
  '933', // BulkVS alternate test destination in newer guides
  '112', // EU / GSM
  '110',
  '122',
  '133',
  '144',
  '999', // UK
  '000', // AU
  '111', // NZ
]);

/** NANPA premium-rate service codes. `900` is the only interstate premium code;
 *  `976` is the legacy regional code still in use in some areas. */
const PREMIUM_AREA_CODES = new Set(['900', '976']);

/** US and Canada only. BulkVS documents a "North American dialing plan (1+)"
 *  footprint; it documents no rate card for other NANPA territories, so they are
 *  refused rather than assumed to work. */
const ALLOWED_REGIONS = new Set(['US', 'CA']);

const CA_MESSAGE =
  'Calling is limited to US and Canada numbers (NANPA). This platform does not dial other countries.';

/**
 * Strips what a user or a `tel:` link may legitimately add, without ever
 * inventing digits. Returns `null` when nothing dialable is left.
 */
export function normalizeDestinationInput(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw
    .trim()
    // Common dial-plan noise that is unambiguous and carries no digits:
    .replace(/^tel:/i, '')
    .replace(/^sip:/i, '')
    .replace(/@.*$/, '')
    .replace(/[\s()\u00a0\u2013\u2014-]/g, '');
  if (!trimmed) return null;
  // A leading "00" is an international prefix in most of the world, but in NANPA
  // dialling it is only ever part of a toll-free number. Do not translate it.
  return trimmed;
}

function classifyEmergency(digits: string): boolean {
  const bare = digits.replace(/^\+/, '').replace(/\D/g, '');
  if (EMERGENCY_DESTINATIONS.has(bare)) return true;
  // `+1<area>...` forms of the NANPA emergency/test numbers.
  if (/^1(911|922|933)$/.test(bare)) return true;
  // An emergency short code reached through a country code, e.g. `+43112`
  // (Austria) or `+33112`. No PSTN subscriber number is six digits or shorter,
  // so this can never swallow a real destination.
  if (bare.length <= 6) {
    for (const code of EMERGENCY_DESTINATIONS) {
      if (bare === code) return true;
      if (bare.endsWith(code)) return true;
    }
  }
  return false;
}

function refuse(
  reason: SoftphoneDialReason,
  message: string,
  normalized: string | null = null,
): SoftphoneDialCheckDto {
  return {
    raw: '',
    normalized,
    allowed: false,
    reason,
    message,
    destinationClass: destinationClassFor(reason),
  };
}

function destinationClassFor(
  reason: SoftphoneDialReason,
): SoftphoneDialCheckDto['destinationClass'] {
  switch (reason) {
    case 'emergency_not_supported':
      return 'emergency';
    case 'premium_rate_blocked':
      return 'premium';
    case 'unsupported_destination_country':
    case 'carrier_unsupported':
      return 'international';
    case 'empty':
    case 'unparseable':
    case 'invalid_nanpa':
      return 'unknown';
    default:
      return 'nanpa';
  }
}

/**
 * The last gate before an outbound call is authorized. Keeping this synchronous
 * and dependency-free means it also runs in the browser for instant feedback —
 * but the server always re-runs it and the server's answer is the one that counts.
 */
export function checkDestination(raw: string): SoftphoneDialCheckDto {
  const cleaned = normalizeDestinationInput(raw);
  if (!cleaned) {
    return { ...refuse('empty', 'Enter a number to call.'), raw };
  }

  const digitsOnly = cleaned.replace(/^\+/, '').replace(/\D/g, '');

  // 1. Emergency, before anything else.
  if (classifyEmergency(cleaned.replace(/\D/g, ''))) {
    return {
      ...refuse(
        'emergency_not_supported',
        'Emergency calling is not available on this line. Use a mobile phone or a landline to call 911, 112 or your local emergency number.',
      ),
      raw,
    };
  }

  // 2. Premium rate, in the forms a user actually types.
  const nanoTrimmed = digitsOnly.replace(/^1(?=\d{10}$)/, '');
  if (/^\d{10}$/.test(nanoTrimmed) && PREMIUM_AREA_CODES.has(nanoTrimmed.slice(0, 3))) {
    return {
      ...refuse(
        'premium_rate_blocked',
        'Premium-rate numbers (900/976) are blocked on this line.',
        `+1${nanoTrimmed}`,
      ),
      raw,
    };
  }

  // 3. Country. A leading `+` is authoritative: never fall back to a US reading
  //    of an international number, and never rewrite one into NANPA.
  if (cleaned.startsWith('+')) {
    const parsed = parsePhoneNumberFromString(cleaned);
    if (!parsed) {
      return { ...refuse('unparseable', "That doesn't look like a phone number."), raw };
    }
    if (parsed.countryCallingCode !== '1') {
      return {
        ...refuse('unsupported_destination_country', CA_MESSAGE, parsed.number),
        raw,
      };
    }
    if (!parsed.country || !ALLOWED_REGIONS.has(parsed.country)) {
      return {
        ...refuse(
          'carrier_unsupported',
          'This line can only reach US and Canada numbers. Other North American territories are not supported by the carrier.',
          parsed.number,
        ),
        raw,
      };
    }
    if (!parsed.isValid()) {
      return {
        ...refuse('invalid_nanpa', 'That US/Canada number is not valid.', parsed.number),
        raw,
      };
    }
    const check = accept(parsed.number);
    return { ...check, raw };
  }

  // 4. No `+`. Anything with a country code other than 1 is still foreign, and an
  //    eleven-digit `1XXXXXXXXXX` is NANPA.
  if (/^\d{11}$/.test(digitsOnly) && digitsOnly.startsWith('1')) {
    const parsed = parsePhoneNumberFromString(`+${digitsOnly}`);
    if (parsed?.country && !ALLOWED_REGIONS.has(parsed.country)) {
      return {
        ...refuse(
          'carrier_unsupported',
          'This line can only reach US and Canada numbers. Other North American territories are not supported by the carrier.',
          parsed.number,
        ),
        raw,
      };
    }
    if (!parsed?.isValid()) {
      return { ...refuse('invalid_nanpa', 'That US/Canada number is not valid.', null), raw };
    }
    return { ...accept(parsed.number), raw };
  }

  if (/^\d{10}$/.test(digitsOnly)) {
    // A bare 10-digit string is read as NANPA, which is the only plan this
    // platform dials. This is the normal way a US user types a number, and the
    // portal always shows the resulting `+1…` form before dialling, so the
    // interpretation is never silent. `normalizeDialablePhoneNumber` applies the
    // NANPA NXX rules. Note it validates *format*, not area-code assignment: an
    // unassigned but well-formed number is passed to the carrier, which is the
    // authority on routability, and its SIP response becomes a readable notice.
    const e164 = normalizeDialablePhoneNumber(digitsOnly);
    if (!e164) {
      return { ...refuse('invalid_nanpa', 'That US/Canada number is not valid.', null), raw };
    }
    const parsed = parsePhoneNumberFromString(e164);
    if (parsed?.country && !ALLOWED_REGIONS.has(parsed.country)) {
      return {
        ...refuse(
          'carrier_unsupported',
          'This line can only reach US and Canada numbers. Other North American territories are not supported by the carrier.',
          e164,
        ),
        raw,
      };
    }
    return { ...accept(e164), raw };
  }

  // 5. Anything longer that is not `+`-prefixed is most likely a foreign number
  //    typed without its plus. Say so instead of silently rewriting it.
  if (/^\d{8,15}$/.test(digitsOnly)) {
    return {
      ...refuse(
        'unsupported_destination_country',
        'Enter the number in international format (+country code). This line can only call US and Canada numbers.',
        null,
      ),
      raw,
    };
  }

  return { ...refuse('unparseable', "That doesn't look like a phone number."), raw };
}

function accept(e164: string): SoftphoneDialCheckDto {
  return {
    raw: e164,
    normalized: e164,
    allowed: true,
    reason: null,
    message: 'Ready to call.',
    destinationClass: 'nanpa',
  };
}

/**
 * Returns the E.164 form for a permitted destination, or `null`. Used by the
 * intent service, which must not trust the browser's own verdict.
 */
export function permittedDestinationE164(raw: string): string | null {
  const check = checkDestination(raw);
  return check.allowed ? check.normalized : null;
}

/**
 * How a dialled number is presented to FreeSWITCH.
 *
 * BulkVS accepts 10-digit, 11-digit and E.164 caller IDs, and its documented
 * outbound RURI form is `1NXXNXXXXXX@sip.bulkvs.com`. FreeSWITCH therefore dials
 * the *national* number and the gateway prepends `1`; the dialplan is responsible
 * for that, not this module. Exported for the dialplan test fixture.
 */
export function nanpaNationalNumber(e164: string): string | null {
  if (!/^\+1[2-9]\d{9}$/.test(e164)) return null;
  return e164.slice(2);
}
