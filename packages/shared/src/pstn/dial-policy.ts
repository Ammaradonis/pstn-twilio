/**
 * Destination policy for the VoIP.ms and Telnyx softphones.
 *
 * Why this is not `checkDestination` from `../softphone/dial-policy`:
 *
 *  - The BulkVS platform is contractually NANPA-only (ADR-3), and that function
 *    encodes it. Reusing it would have made the two new carriers inherit a policy
 *    that belongs to a different account, and widening *it* would have widened
 *    BulkVS.
 *  - VoIP.ms and Telnyx both sell international termination, but whether a given
 *    account may use it is an account setting (`lock_international` at VoIP.ms,
 *    `whitelisted_destinations` on a Telnyx outbound voice profile). So the policy
 *    takes the answer as an argument instead of assuming either way.
 *
 * The rules below are the union of what both carriers refuse, plus the platform's
 * own. Every refusal carries a stable `reason` so the UI can be specific and the
 * audit log can be counted, and so nothing is ever collapsed into "invalid".
 */

export type PstnDialRefusal =
  | 'empty'
  | 'too_short'
  | 'too_long'
  | 'not_a_number'
  | 'emergency_not_supported'
  | 'premium_rate_blocked'
  | 'international_not_enabled'
  | 'country_not_permitted'
  | 'invalid_nanpa';

export interface PstnDialCheck {
  allowed: boolean;
  normalized: string | null;
  /** `nanpa` | `international` | `emergency` | `premium` | `invalid` */
  destinationClass: PstnDialClass;
  reason: PstnDialRefusal | null;
  message: string;
}

export type PstnDialClass = 'nanpa' | 'international' | 'emergency' | 'premium' | 'invalid';

/**
 * Emergency numbers, per region, that this platform must never dial. It is a
 * list rather than a pattern because an over-broad pattern is exactly how a
 * legitimate number gets refused.
 */
const EMERGENCY = new Set([
  '911',
  '922',
  '933',
  '112',
  '110',
  '122',
  '133',
  '144',
  '999',
  '000',
  '111',
  '118',
  '119',
  '102',
  '108',
]);

const EMERGENCY_E164 = new Set([
  '+1911',
  '+1922',
  '+1933',
  '+43112',
  '+43122',
  '+43133',
  '+43144',
  '+49110',
  '+44112',
  '+44199',
  '+44111',
  '+61112',
  '+61191',
  '+61100',
  '+61000',
  '+33112',
  '+33118',
  '+39112',
  '+48112',
]);

/** NANPA premium-rate: 900 interstate, 976 legacy regional. */
const PREMIUM_NATIONAL = /^(900|976)\d{7}$/;

/**
 * Country codes an operator may enable explicitly. Deliberately a short list of
 * codes that Terminate sanely from both carriers and that the operator plausibly
 * dials; it is configuration, not a claim of coverage.
 */
export const PERMITTED_COUNTRY_CODES = [
  '1',
  '43',
  '49',
  '44',
  '33',
  '39',
  '34',
  '31',
  '48',
  '41',
  '46',
  '47',
  '45',
  '358',
  '353',
  '351',
  '30',
  '36',
  '420',
  '372',
  '371',
  '370',
  '352',
  '356',
  '357',
  '385',
  '386',
  '421',
  '43',
] as const;

export interface PstnDialOptions {
  /**
   * True only when the operator has enabled international termination for this
   * provider. Defaults to false: an unconfigured carrier must not be able to
   * produce an international call by accident.
   */
  allowInternational?: boolean;
  /** Extra E.164 country codes to permit; merges with PERMITTED_COUNTRY_CODES. */
  allowedCountryCodes?: readonly string[];
}

export function normalizePstnDestination(
  raw: string,
  options: PstnDialOptions = {},
): PstnDialCheck {
  const refuse = (
    reason: PstnDialRefusal,
    message: string,
    destinationClass: PstnDialClass = 'invalid',
  ): PstnDialCheck => ({ allowed: false, normalized: null, destinationClass, reason, message });

  if (typeof raw !== 'string' || raw.trim() === '') {
    return refuse('empty', 'Enter a number to call.');
  }

  const trimmed = raw.trim();
  // `*` and `#` are never a destination; they are tones, sent during a call.
  if (/[*#]/.test(trimmed)) {
    return refuse('not_a_number', 'A destination cannot contain * or #.');
  }

  // Emergency classification happens on the digits the user typed, before any
  // country-code guessing or length rule, so `112`, `1 911` and `+43 112` are all
  // refused as emergency rather than reported as a malformed number.
  const bareDigits = trimmed.replace(/[^\d]/g, '');
  const punctuationFree = trimmed.replace(/[\s()\-.]/g, '');
  if (
    EMERGENCY.has(bareDigits) ||
    EMERGENCY.has(punctuationFree) ||
    // A national form with the country code: 1 + a three-digit emergency code.
    (bareDigits.length === 4 && bareDigits.startsWith('1') && EMERGENCY.has(bareDigits.slice(1))) ||
    (trimmed.startsWith('+') && EMERGENCY_E164.has(`+${bareDigits}`))
  ) {
    return refuse(
      'emergency_not_supported',
      'Emergency calling is not available on this softphone. Use a mobile or landline phone.',
      'emergency',
    );
  }

  const hasPlus = trimmed.startsWith('+');
  const digits = trimmed.replace(/[^\d]/g, '');
  if (digits === '') return refuse('not_a_number', 'Enter a number to call.');

  // Country-code resolution.
  let e164: string;
  let destinationClass: PstnDialClass = 'nanpa';

  if (hasPlus) {
    e164 = `+${digits}`;
    if (e164 !== '+1' && !e164.startsWith('+1')) destinationClass = 'international';
  } else if (bareDigits.length === 11 && bareDigits.startsWith('1')) {
    e164 = `+${bareDigits}`;
  } else if (bareDigits.length === 10) {
    // A bare 10-digit number is NANPA (the operator's dialling plan and both
    // carriers' primary coverage). It is never guessed as another country.
    e164 = `+1${bareDigits}`;
  } else if (bareDigits.startsWith('0')) {
    // National-trunk prefixes (0…) are ambiguous across countries and must be
    // refused before the length rule, or a 12-digit `0…` number would be read as
    // an international number in a country nobody selected.
    return refuse(
      'international_not_enabled',
      'Enter the number in international format (starting with +) so it can be routed unambiguously.',
    );
  } else if (bareDigits.length > 11 && bareDigits.length <= 15) {
    // International without the `+`. Interpreted as a full E.164 body only when
    // international is enabled, otherwise refused rather than truncated.
    e164 = `+${bareDigits}`;
    destinationClass = 'international';
  } else {
    return refuse(
      bareDigits.length < 10 ? 'too_short' : 'too_long',
      bareDigits.length < 10
        ? 'That number is too short. Enter a 10-digit number or a full international number.'
        : 'That number is too long to be a phone number.',
    );
  }

  if (e164.length < 8) return refuse('too_short', 'That number is too short.');
  if (e164.length > 16) return refuse('too_long', 'That number is too long.');

  if (EMERGENCY_E164.has(e164)) {
    return refuse(
      'emergency_not_supported',
      'Emergency calling is not available on this softphone. Use a mobile or landline phone.',
      'emergency',
    );
  }

  if (destinationClass === 'nanpa') {
    if (!/^\+1[2-9]\d{2}[2-9]\d{6}$/.test(e164)) {
      return refuse(
        'invalid_nanpa',
        'That is not a valid US or Canadian number (area code and exchange cannot start with 0 or 1).',
      );
    }
    const national = e164.slice(2);
    if (PREMIUM_NATIONAL.test(national)) {
      return refuse(
        'premium_rate_blocked',
        'Premium-rate numbers (900/976) are blocked on this softphone.',
        'premium',
      );
    }
    return {
      allowed: true,
      normalized: e164,
      destinationClass: 'nanpa',
      reason: null,
      message: 'Ready to dial.',
    };
  }

  // International.
  const permitted = new Set<string>([
    ...PERMITTED_COUNTRY_CODES,
    ...(options.allowedCountryCodes ?? []),
  ]);
  const country = matchCountryCode(e164.slice(1), permitted);
  if (!country) {
    return refuse(
      'country_not_permitted',
      'That country is not enabled for this carrier. Ask the owner to allow it before dialling.',
      'international',
    );
  }
  if (!options.allowInternational) {
    return refuse(
      'international_not_enabled',
      'International calling is switched off for this carrier. Only US and Canadian numbers can be dialled.',
      'international',
    );
  }

  return {
    allowed: true,
    normalized: e164,
    destinationClass: 'international',
    reason: null,
    message: 'Ready to dial.',
  };
}

/**
 * Longest-prefix match against the permitted set. Returns the matched code, or
 * null when no permitted code is a prefix. Longest-first so `+358` beats `+3`.
 */
function matchCountryCode(digits: string, permitted: Set<string>): string | null {
  const candidates = [...permitted].sort((a, b) => b.length - a.length);
  for (const code of candidates) {
    if (digits.startsWith(code)) return code;
  }
  return null;
}

/** E.164 for storage, or null. Never throws. */
export function pstnE164(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const check = normalizePstnDestination(raw, { allowInternational: true });
  return check.allowed ? check.normalized : null;
}

/**
 * Conversation key for a message pair. Sorting the two numbers means an inbound
 * and an outbound message between the same pair always land in one thread,
 * whichever side is "from".
 */
export function pstnConversationKey(provider: string, a: string, b: string): string {
  const [first, second] = [a, b].sort();
  return `${provider.toUpperCase()}|${first}|${second}`;
}
