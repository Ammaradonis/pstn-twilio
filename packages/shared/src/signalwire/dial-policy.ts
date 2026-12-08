import { parsePhoneNumberFromString } from 'libphonenumber-js/max';

import type {
  SignalwireDialCheckDto,
  SignalwireDialReason,
  SignalwireDestinationClass,
} from './types';

/**
 * Outbound destination policy for the SignalWire platform.
 *
 * Self-contained on purpose. It does not import the FreeSWITCH + BulkVS policy
 * (`../softphone/dial-policy.ts`) or the Twilio helpers in `../phone.ts`, so a change made
 * for either of those platforms cannot widen what SignalWire will dial.
 *
 * It is the FIRST of four independent layers (docs/signalwire/01-ARCHITECTURE.md §6):
 *   1. this function, run by the API before an intent is minted (the browser runs it too,
 *      for instant feedback, but its answer is never trusted);
 *   2. the single-use call intent, which binds the exact E.164 destination;
 *   3. the SignalWire FreeSWITCH dialplan, which refuses everything the API did not return;
 *   4. the SignalWire space, which is US + Canada only until International Services are
 *      requested (documented default).
 *
 * Ordering is a security property: emergency and service codes are classified BEFORE any
 * normalisation or country logic, so no later edit to the NANPA path can make `911`
 * routable. SignalWire documents that a 911 call from a number without an E911 address
 * "still connects" and costs $100, so this refusal is a money and a safety control.
 */

/** Emergency and emergency-test numbers, in every form a user plausibly types. */
const EMERGENCY_CODES = new Set([
  '911', // NANPA
  '933', // E911 address read-back test (SignalWire documents dialing 933)
  '922', // carrier E911 test line
  '112', // GSM / EU
  '999', // UK
  '000', // AU
  '111', // NZ
  '110', // DE/AT police
  '122', // AT fire
  '133', // AT police
  '144', // AT ambulance
  '118', // IT/JP
  '119', // JP/KR
]);

/** N11 service codes other than 911 (211, 311, …, 811). Never routable from a softphone. */
const N11 = /^[2-8]11$/;

/** NANPA premium and pay-per-call codes. */
const PREMIUM_NPAS = new Set(['900', '976']);
/** Exchanges historically billed as pay-per-call inside ordinary area codes. */
const PREMIUM_NXXS = new Set(['976']);

/**
 * Non-geographic NANPA codes whose rating is not documented for a US + Canada account:
 * personal communications (5XX easily recognisable codes), carrier services (700),
 * international inbound (456), Canadian non-geographic (600, 622), paid toll-free
 * (880-882). Refused rather than assumed cheap.
 */
const NON_GEOGRAPHIC_NPAS = new Set([
  '456',
  '500',
  '521',
  '522',
  '523',
  '524',
  '525',
  '526',
  '527',
  '528',
  '529',
  '532',
  '533',
  '535',
  '538',
  '542',
  '543',
  '544',
  '545',
  '546',
  '547',
  '549',
  '550',
  '552',
  '553',
  '554',
  '556',
  '558',
  '566',
  '569',
  '577',
  '578',
  '588',
  '589',
  '600',
  '622',
  '700',
  '880',
  '881',
  '882',
]);

/**
 * NANPA area codes that belong to OTHER countries or to US territories. They dial like
 * US numbers but are international (or separately rated) calls, and they are the classic
 * "one-ring" fraud targets (e.g. 809, 876, 473). Listed explicitly so the refusal does
 * not depend on libphonenumber metadata alone; the region check below is a second belt.
 */
const NANPA_TERRITORY_NPAS: Record<string, string> = {
  '242': 'Bahamas',
  '246': 'Barbados',
  '264': 'Anguilla',
  '268': 'Antigua and Barbuda',
  '284': 'British Virgin Islands',
  '340': 'US Virgin Islands',
  '345': 'Cayman Islands',
  '441': 'Bermuda',
  '473': 'Grenada',
  '649': 'Turks and Caicos',
  '658': 'Jamaica',
  '664': 'Montserrat',
  '670': 'Northern Mariana Islands',
  '671': 'Guam',
  '684': 'American Samoa',
  '721': 'Sint Maarten',
  '758': 'Saint Lucia',
  '767': 'Dominica',
  '784': 'Saint Vincent and the Grenadines',
  '787': 'Puerto Rico',
  '809': 'Dominican Republic',
  '829': 'Dominican Republic',
  '849': 'Dominican Republic',
  '868': 'Trinidad and Tobago',
  '869': 'Saint Kitts and Nevis',
  '876': 'Jamaica',
  '939': 'Puerto Rico',
};

const ALLOWED_REGIONS = new Set(['US', 'CA']);

const MAX_INPUT_LENGTH = 40;

export const SIGNALWIRE_POLICY_SUMMARY = {
  destinations: 'US and Canada (NANPA) numbers only.',
  emergency:
    'Emergency numbers (911, 933, 112, …) are refused. Use a mobile phone or a landline for emergencies.',
  international:
    'International, premium-rate, non-geographic and Caribbean NANPA numbers are refused.',
} as const;

/** E.164 shape of a dialable NANPA number (`+1NXXNXXXXXX`). */
export const SIGNALWIRE_NANPA_E164 = /^\+1[2-9]\d{2}[2-9]\d{6}$/;

export function isSignalwireNanpaE164(value: string): boolean {
  return SIGNALWIRE_NANPA_E164.test(value);
}

function classFor(reason: SignalwireDialReason): SignalwireDestinationClass {
  switch (reason) {
    case 'emergency_blocked':
      return 'emergency';
    case 'premium_rate_blocked':
      return 'premium';
    case 'service_code_blocked':
    case 'short_code_blocked':
      return 'service';
    case 'international_blocked':
    case 'nanpa_territory_blocked':
      return 'international';
    default:
      return 'unknown';
  }
}

function refuse(
  raw: string,
  reason: SignalwireDialReason,
  message: string,
  normalized: string | null = null,
): SignalwireDialCheckDto {
  return { raw, normalized, allowed: false, reason, message, destinationClass: classFor(reason) };
}

const EMERGENCY_MESSAGE =
  'Emergency calling is not available on the SignalWire line. Use a mobile phone or a landline to call 911, 112 or your local emergency number.';
const INTERNATIONAL_MESSAGE =
  'The SignalWire line can only call US and Canada numbers. International calling is not enabled.';

function isEmergency(digits: string): boolean {
  if (EMERGENCY_CODES.has(digits)) return true;
  if (/^1(911|933|922)$/.test(digits)) return true;
  // A short code reached through a country or trunk prefix (`+43112`, `0112`). No PSTN
  // subscriber number is six digits or shorter, so this cannot swallow a real number.
  if (digits.length <= 6) {
    for (const code of EMERGENCY_CODES) if (digits.endsWith(code)) return true;
  }
  return false;
}

/**
 * Classifies one destination. Pure and synchronous so the browser can show the verdict
 * as the user types; the API always re-runs it, and only the API's answer counts.
 */
export function checkSignalwireDestination(input: unknown): SignalwireDialCheckDto {
  const raw = typeof input === 'string' ? input : '';
  const trimmed = raw.trim();
  if (!trimmed) return refuse(raw, 'empty', 'Enter a number to call.');
  if (trimmed.length > MAX_INPUT_LENGTH) {
    return refuse(raw, 'unparseable', "That doesn't look like a phone number.");
  }

  // Arbitrary SIP URIs are never dialable: the platform calls telephone numbers only.
  if (/[@;]/.test(trimmed) || /^sips?:/i.test(trimmed)) {
    return refuse(
      raw,
      'sip_uri_not_allowed',
      'Only telephone numbers can be called, not SIP addresses.',
    );
  }

  const withoutScheme = trimmed.replace(/^tel:/i, '');
  // Unambiguous punctuation people paste; nothing that could carry a digit.
  const compact = withoutScheme.replace(/[\s().\-\u00a0\u2010-\u2015]/g, '');
  if (/[*#]/.test(compact)) {
    return refuse(
      raw,
      'service_code_blocked',
      'Star and hash service codes cannot be dialed on this line.',
    );
  }
  if (!/^\+?\d+$/.test(compact)) {
    return refuse(raw, 'unparseable', "That doesn't look like a phone number.");
  }

  const plus = compact.startsWith('+');
  const digits = compact.replace(/^\+/, '');

  // 1. Emergency, first and unconditionally.
  if (isEmergency(digits)) return refuse(raw, 'emergency_blocked', EMERGENCY_MESSAGE);

  // 2. N11 and short codes.
  if (N11.test(digits) || /^1[2-8]11$/.test(digits)) {
    return refuse(
      raw,
      'service_code_blocked',
      'Service codes such as 411 or 611 cannot be dialed on this line.',
    );
  }
  if (digits.length >= 4 && digits.length <= 6 && !plus) {
    return refuse(raw, 'short_code_blocked', 'Short codes cannot be dialed on this line.');
  }

  // 3. Reduce to a 10-digit NANPA national number, or refuse as international.
  let national: string | null = null;
  if (plus) {
    if (!digits.startsWith('1')) {
      const parsed = parsePhoneNumberFromString(`+${digits}`);
      return refuse(raw, 'international_blocked', INTERNATIONAL_MESSAGE, parsed?.number ?? null);
    }
    national = digits.slice(1);
  } else if (/^(011|00)/.test(digits)) {
    return refuse(raw, 'international_blocked', INTERNATIONAL_MESSAGE);
  } else if (digits.length === 11 && digits.startsWith('1')) {
    national = digits.slice(1);
  } else if (digits.length === 10) {
    national = digits;
  } else if (digits.length > 11) {
    return refuse(
      raw,
      'international_blocked',
      'Enter the number in +1 format. The SignalWire line can only call US and Canada numbers.',
    );
  }
  if (!national || !/^\d{10}$/.test(national)) {
    return refuse(raw, 'invalid_nanpa', 'That is not a valid US or Canada number.');
  }

  const npa = national.slice(0, 3);
  const nxx = national.slice(3, 6);
  const e164 = `+1${national}`;

  // 4. Emergency and service codes in NPA/NXX position (e.g. +1 911 …).
  if (npa === '911' || nxx === '911')
    return refuse(raw, 'emergency_blocked', EMERGENCY_MESSAGE, e164);
  if (PREMIUM_NPAS.has(npa) || PREMIUM_NXXS.has(nxx)) {
    return refuse(raw, 'premium_rate_blocked', 'Premium-rate numbers (900/976) are blocked.', e164);
  }
  if (!/^[2-9]\d{2}$/.test(npa) || !/^[2-9]\d{2}$/.test(nxx) || N11.test(npa) || N11.test(nxx)) {
    return refuse(raw, 'invalid_nanpa', 'That is not a valid US or Canada number.', e164);
  }
  if (NON_GEOGRAPHIC_NPAS.has(npa)) {
    return refuse(
      raw,
      'service_code_blocked',
      `Non-geographic ${npa} numbers are not enabled on this line.`,
      e164,
    );
  }
  const territory = NANPA_TERRITORY_NPAS[npa];
  if (territory) {
    return refuse(
      raw,
      'nanpa_territory_blocked',
      `+1 ${npa} is ${territory}, which is billed as an international call. Only US and Canada numbers can be called.`,
      e164,
    );
  }

  // 5. Metadata check: the region must be US or CA, and the number must be valid.
  const parsed = parsePhoneNumberFromString(e164);
  if (!parsed)
    return refuse(raw, 'invalid_nanpa', 'That is not a valid US or Canada number.', e164);
  if (parsed.country && !ALLOWED_REGIONS.has(parsed.country)) {
    return refuse(raw, 'nanpa_territory_blocked', INTERNATIONAL_MESSAGE, e164);
  }
  if (!parsed.isValid()) {
    return refuse(raw, 'invalid_nanpa', 'That is not a valid US or Canada number.', e164);
  }

  return {
    raw,
    normalized: parsed.number,
    allowed: true,
    reason: null,
    message: 'Ready to call.',
    destinationClass: 'nanpa',
  };
}

/** The E.164 form of a permitted destination, or null. The API's intent path uses this. */
export function signalwireDestinationE164(input: unknown): string | null {
  const check = checkSignalwireDestination(input);
  return check.allowed ? check.normalized : null;
}
