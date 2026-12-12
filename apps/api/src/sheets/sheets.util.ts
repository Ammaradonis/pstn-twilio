/**
 * Small pure helpers for the Sheets module.
 */

import { type DialingCountry, MORE_PHONE_NUMBERS_LIMIT } from '@pstn-twilio/shared';

/**
 * Zones whose readers write the clock the other way round. Vienna reads "17:45",
 * never "5:45pm", and the status cell is read by the person who was called.
 */
const HOUR24_ZONES = new Set(['Europe/Vienna']);

/**
 * Format a moment as "5:45pm" — or "17:45" in a zone that reads a 24-hour
 * clock — in the given IANA time zone. Intl applies the zone's DST rules for
 * that date, so clock changes need no special handling.
 */
export function formatLocalTime(date: Date, timeZone: string): string {
  if (HOUR24_ZONES.has(timeZone)) {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(date);
    const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
    return `${get('hour')}:${get('minute')}`;
  }
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('hour')}:${get('minute')}${get('dayPeriod').toLowerCase()}`;
}

/** Weekday name ("Monday") of a moment in the given time zone. */
export function formatLocalWeekday(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'long' }).format(date);
}

/** Weekday name in German ("Samstag"), for a zone that reads German. */
export function formatLocalWeekdayDe(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('de-AT', { timeZone, weekday: 'long' }).format(date);
}

/**
 * Format a moment for the status column with time and weekday:
 * "5:40pm on a Sunday" or "9:29pm on a Friday" — and "17:45 am Samstag" for a
 * reader in Vienna, because the cell is read by the person who was called.
 */
export function formatStatusTime(date: Date, timeZone: string): string {
  const time = formatLocalTime(date, timeZone);
  if (HOUR24_ZONES.has(timeZone)) return `${time} am ${formatLocalWeekdayDe(date, timeZone)}`;
  return `${time} on a ${formatLocalWeekday(date, timeZone)}`;
}

/**
 * A phone number the way a local reader writes it: no country code, digits
 * only. +442045726501 → 02045726501, +16672206726 → 6672206726.
 */
export function stripCountryCode(e164: string): string {
  return nationalDigits(e164) ?? e164.replace(/\D/g, '');
}

/** Austria's country code. Its national form keeps the trunk 0: +43 1 53113 → 0153113. */
const AT_COUNTRY_CODE = '43';

/** A date ("01.03.2026") is not a phone number, even when its digits start with 0. */
const DATE_IN_TEXT = /^\s*\d{1,2}\s*[./]\s*\d{1,2}\s*[./]\s*\d{2,4}\s*$/;

/**
 * Austria written with its country code, as national digits: "+43 1 53113" →
 * "0153113", "+43 664 1234567" → "06641234567", "+43 (0)1 53113" → "0153113".
 * Only ever called for input that spells out "+43" or "0043": a bare
 * "4312345678" is a NANP number with area code 431, not Vienna.
 */
function austrianNational(digits: string): string | null {
  let rest = digits.slice(AT_COUNTRY_CODE.length);
  // The trunk 0 written in brackets after the country code is not part of it.
  if (rest.startsWith('0')) rest = rest.slice(1);
  if (rest.length < 4 || rest.length > 12) return null;
  return `0${rest}`;
}

/**
 * National digits of a US, UK or Austrian number written in any common format,
 * so that "+1 (205) 555-1234", "205.555.1234" and "12055551234" all compare
 * equal, as do "+44 20 4572 6501" and "020 4572 6501", and "+43 1 53113" and
 * "01 531 13". Returns null for text that isn't a plausible phone number.
 *
 * `country` is only needed for a number written the national way, with no
 * country code to read: "01 531 13" and "0664 1234567" are Austrian, and only
 * the row knows that. Without it the US and UK rules decide, as before.
 */
export function nationalDigits(raw: string, country?: DialingCountry): string | null {
  const spelledOut = /^\s*(?:\+|00)/.test(raw.trim());
  let digits = raw.replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  // Austria spelled with its country code. Unambiguous, so no hint is needed.
  if (spelledOut && digits.startsWith(AT_COUNTRY_CODE)) {
    const at = austrianNational(digits);
    if (at) return at;
  }
  // UK written as "+44 (0)20 …".
  if (digits.startsWith('440') && digits.length === 13) return `0${digits.slice(3)}`;
  // UK with country code: 44 + 10 digits (the trunk 0 is dropped).
  if (digits.startsWith('44') && digits.length === 12) return `0${digits.slice(2)}`;
  // UK national: 0 + 10 digits, but only when no Austrian hint says otherwise:
  // "01470060641" is Vienna (01 470060641), not the Isle of Skye.
  if (digits.startsWith('0') && digits.length === 11 && country !== 'AT') return digits;
  // NANP with country code.
  if (digits.startsWith('1') && digits.length === 11) return digits.slice(1);
  // NANP national. No NANP number starts with 0, so a ten-digit number that
  // does is a national number in a plan with a trunk prefix (Austria's "02732
  // 77198"), and reading it as +1 wrote "+10273277198" into the sheet.
  if (digits.length === 10 && !digits.startsWith('0')) return digits;
  // A national Austrian number, only when the row says the number is Austrian.
  // Vienna landlines are short ("01 531 13" is 7 digits), which is why this
  // branch runs after the US and UK rules rather than before them.
  if (country === 'AT' && digits.startsWith('0') && digits.length >= 7 && digits.length <= 13) {
    return DATE_IN_TEXT.test(raw) ? null : digits;
  }
  return null;
}

/**
 * True when a sheet cell holds the given number. A cell may list more than
 * one number ("205-555-1234 / 205-555-9999"), so each piece is checked.
 */
export function cellHasPhone(cell: string, target: string): boolean {
  if (!cell.trim()) return false;
  const pieces = [cell, ...cell.split(/[/,;|\n]|\bor\b|\s{2,}/i)];
  return pieces.some((piece) => {
    if (nationalDigits(piece) === target) return true;
    // Sheets turns a typed 02045726501 into the number 2045726501.
    return target.startsWith('0') && piece.replace(/\D/g, '') === target.slice(1);
  });
}

/** Header text reduced to lowercase letters and digits ("E-mail Address" → "emailaddress"). */
export function normalizeHeader(header: unknown): string {
  return String(header ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

/** A1 range for a whole tab or a single cell, with the tab name quoted. */
export function a1(sheetTitle: string, cell?: string): string {
  const quoted = `'${sheetTitle.replace(/'/g, "''")}'`;
  return cell ? `${quoted}!${cell}` : quoted;
}

/** 1-based column index to A1 letters: 1 → A, 27 → AA. */
export function columnLetter(col: number): string {
  let s = '';
  let n = col;
  while (n > 0) {
    n--;
    s = String.fromCharCode(65 + (n % 26)) + s;
    n = Math.floor(n / 26);
  }
  return s;
}

const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;

/** First email address found in a cell, or null. */
export function extractEmail(cell: string): string | null {
  return EMAIL_RE.exec(cell)?.[0] ?? null;
}

/**
 * Every email address in a cell (or a stored recipient list), in order, each
 * once (case doesn't matter). The email finder writes all the addresses it
 * found for a school as "a@x.com, b@y.com"; a follow-up goes to all of them.
 */
export function extractEmails(cell: string | null | undefined): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const match of String(cell ?? '').matchAll(new RegExp(EMAIL_RE.source, 'gi'))) {
    const address = match[0].replace(/^[.]+|[.]+$/g, '');
    const key = address.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(address);
    }
  }
  return out;
}

/** Recipients as one To: value / emailTo column: "a@x.com, b@y.com". */
export function joinRecipients(addresses: readonly string[]): string | null {
  return addresses.length ? addresses.join(', ') : null;
}

/** `extra` added after `base`, skipping addresses `base` already has. */
export function mergeRecipients(base: readonly string[], extra: readonly string[]): string[] {
  return extractEmails([...base, ...extra].join(' '));
}

/** Whether two recipient lists share an address. */
export function sharesRecipient(a: string | null | undefined, b: readonly string[]): boolean {
  const mine = new Set(extractEmails(a).map((x) => x.toLowerCase()));
  return b.some((x) => mine.has(x.toLowerCase()));
}

/** `addresses` without the ones in `drop` (case doesn't matter). */
export function withoutAddresses(
  addresses: readonly string[],
  drop: Iterable<string> | null | undefined,
): string[] {
  const gone = new Set([...(drop ?? [])].map((x) => x.toLowerCase()));
  return gone.size ? addresses.filter((a) => !gone.has(a.toLowerCase())) : [...addresses];
}

/** email_finder_rows.email is VarChar(2000). */
export const ADDRESS_LIST_MAX_CHARS = 2000;

/**
 * As many whole addresses as fit in `max` characters once joined with ", ",
 * best first. Cutting the joined string instead (what `clip` did) could end the
 * list halfway through an address, which `extractEmails` then quietly dropped
 * or, worse, kept as a different, wrong address.
 */
export function fitAddressList(
  addresses: readonly string[],
  max = ADDRESS_LIST_MAX_CHARS,
): { kept: string[]; dropped: string[] } {
  const kept: string[] = [];
  const dropped: string[] = [];
  let length = 0;
  for (const address of addresses) {
    const next = length + (kept.length ? 2 : 0) + address.length;
    if (next <= max && dropped.length === 0) {
      kept.push(address);
      length = next;
    } else {
      dropped.push(address);
    }
  }
  return { kept, dropped };
}

/**
 * A cell's text with `add` appended after what is already there, so a note
 * typed next to an address ("info@x.com (front desk)") survives. Only the
 * addresses the cell doesn't hold yet are added; unchanged when there are none.
 */
export function appendAddresses(cell: string, add: readonly string[]): string {
  const fresh = withoutAddresses(extractEmails(add.join(' ')), extractEmails(cell));
  if (fresh.length === 0) return cell;
  const base = cell.trim().replace(/[\s,;|]+$/, '');
  return base ? `${base}, ${fresh.join(', ')}` : fresh.join(', ');
}

// ── Phone numbers (the morePhoneNumbers column) ──────────────────────────────

/**
 * A run of digits with the separators phone numbers are written with:
 * "+1 (205) 555-1234", "205.555.1234", "020 4572 6501", "205-555-1234 ext 2"
 * (the extension digits are dropped by nationalDigits' length rule), and the
 * short Austrian forms "01 531 13" / "0664 123 45 67".
 */
const PHONE_IN_TEXT = /\+?\d[\d\s().-]{5,22}\d/g;

/**
 * Every phone number in a cell, as national digits (US "2055551234", UK
 * "02045726501", Austria "0153113"), each once. Anything that isn't a whole
 * number is left out, which is what keeps dates, ZIP codes and prices out of
 * the morePhoneNumbers column. `country` lets a national Austrian number be
 * read as one; without it, only numbers with a country code can be Austrian.
 */
export function extractPhones(cell: string | null | undefined, country?: DialingCountry): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const match of String(cell ?? '').matchAll(PHONE_IN_TEXT)) {
    const digits = nationalDigits(match[0], country);
    if (!digits || seen.has(digits)) continue;
    seen.add(digits);
    out.push(digits);
  }
  return out;
}

/**
 * The number in E.164, which is what the morePhoneNumbers column stores: it is
 * unambiguous, and both the dialer and any later campaign can dial it as-is.
 * `country` decides what the national digits are, and every plan here keeps its
 * trunk 0 only nationally: "GB" reads 02045726501 as +442045726501, "AT" reads
 * 0153113 as +43153113, anything else as NANP.
 */
export function phoneE164(national: string, country: DialingCountry = 'US'): string {
  const digits = national.replace(/\D/g, '');
  if (country === 'AT') return `+43${digits.replace(/^0/, '')}`;
  if (country === 'GB') return `+44${digits.replace(/^0/, '')}`;
  return `+1${digits}`;
}

/**
 * The country a row's own number says the business is in. A +43 (however it is
 * spaced, or 0043) is Austrian, and so is a national mobile — 0 + 10 digits
 * starting 05/06, which no UK or NANP number is. A +44, or a national number
 * starting with the UK trunk 0 and 11 digits long, is British.
 */
export function phoneCountry(cell: string | null | undefined): DialingCountry {
  const raw = String(cell ?? '');
  if (/^\s*(?:\+|00)\s*43/.test(raw)) return 'AT';
  if (/\+?\s*44[\s(.-]/.test(raw) || /^\+44/.test(raw.trim())) return 'GB';
  const national = extractPhones(raw)[0];
  if (national && /^0[56]/.test(national) && national.length >= 7) return 'AT';
  if (national?.startsWith('0') && national.length === 11) return 'GB';
  // A bare national number with the trunk 0 that is not the UK's eleven digits
  // cannot be NANP (no NANP number starts with 0), so it is Austrian: "02732
  // 77198" is St. Pölten, and reading it as +1 is what filled the sheet with
  // "+10273277198".
  if (/^0\d{6,}$/.test(raw.replace(/[\s().\-/]/g, ''))) return 'AT';
  return 'US';
}

/**
 * At most `limit` whole numbers, best first, and the ones left out: the
 * morePhoneNumbers column holds up to 10 per cell, so a longer list (a
 * directory page listing a whole federation) is cut rather than overflowing it.
 */
export function limitPhones(
  numbers: readonly string[],
  limit: number = MORE_PHONE_NUMBERS_LIMIT,
): { kept: string[]; dropped: string[] } {
  return { kept: numbers.slice(0, Math.max(0, limit)), dropped: numbers.slice(Math.max(0, limit)) };
}

/** The numbers as one cell: "+12055551234, +12055559999". */
export function joinPhones(numbers: readonly string[]): string | null {
  return numbers.length ? numbers.join(', ') : null;
}

/**
 * The E.164 form of one number a hunt reported, or null when it isn't a whole
 * number. The country comes from the number itself: a +44 (or a national UK
 * 0…) is British, anything else NANP. Storing one form means the same number
 * found on two pages is one number, and any later campaign can dial it as-is.
 */
export function cleanPhoneE164(raw: string, country?: DialingCountry): string | null {
  // A number written nationally ("02732 77198") belongs to the plan the row is
  // in; one that spells out +43/+44/+1 says so itself and the hint must not
  // override it. Without a hint the number's own shape decides, and a leading
  // trunk 0 now reads as Austrian instead of NANP.
  const hint = /^\s*(?:\+|00)/.test(raw.trim()) ? undefined : (country ?? phoneCountry(raw));
  const matched = extractPhones(raw, hint);
  // One number per value: "+12055551234 and +12055559999" is a list, not a number.
  if (matched.length !== 1) return null;
  return phoneE164(matched[0]!, hint ?? phoneCountry(raw));
}

/**
 * A cell's text with `add` appended after what is already there (and only the
 * numbers it doesn't hold yet), so a hand-written number or note survives.
 */
export function appendPhones(cell: string, add: readonly string[]): string {
  const known = new Set(extractPhones(cell));
  const fresh: string[] = [];
  for (const number of add) {
    const key = nationalDigits(number);
    if (!key || known.has(key)) continue;
    known.add(key);
    fresh.push(number);
  }
  if (fresh.length === 0) return cell;
  const base = cell.trim().replace(/[\s,;|]+$/, '');
  return base ? `${base}, ${fresh.join(', ')}` : fresh.join(', ');
}
