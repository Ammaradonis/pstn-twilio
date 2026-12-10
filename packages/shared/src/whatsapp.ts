// WhatsApp outreach over wa.me click-to-chat links, run on the A20e.
//
// The link is the whole mechanism: https://wa.me/<number> opens the chat with
// the number in international format and NO plus sign — wa.me refuses a "+",
// spaces, dashes and a leading zero. Everything that builds or checks a link
// lives here so the dashboard, the API and the phone's runner agree on the
// exact rule, and so a bad number is caught at the desk rather than in the chat.

import type { DialingCountry } from './phone';
import type { CallStatusTag } from './types/call-status-tags';

/** Most WhatsApp DMs in a user's day, until the dashboard changes it. */
export const WHATSAPP_DAILY_LIMIT_DEFAULT = 30;
/** Most in any rolling hour. */
export const WHATSAPP_HOURLY_LIMIT_DEFAULT = 6;
/** Seconds between two DMs; the runner adds up to a third on top. */
export const WHATSAPP_GAP_SECONDS_DEFAULT = 90;
/** Local hours in the dashboard's time zone when DMs may go out. */
export const WHATSAPP_WINDOW_DEFAULT = { start: 9, end: 20 } as const;
/** U.S. Conquest is called from Central time, and its schools are all in the US. */
export const WHATSAPP_TIME_ZONE_DEFAULT = 'America/Chicago';
export const WHATSAPP_LIMITS = {
  daily: { min: 1, max: 150 },
  hourly: { min: 1, max: 40 },
  gap: { min: 30, max: 3600 },
  hour: { min: 0, max: 24 },
} as const;

/** Four DMs per tag: the email sequence paraphrased into WhatsApp, not copied. */
export const WHATSAPP_SEQUENCE_LENGTH = 4;
/**
 * Hours after the first DM that each later step goes out (step 1: as soon as the
 * run reaches it). A day, three days, a week — the email sequence's 2/4/7/10/14/21
 * days squeezed into what a chat can carry before it reads as nagging.
 */
export const WHATSAPP_STEP_HOURS = [0, 22, 70, 166] as const;
/** A late or retried step never lands sooner than this after the last one. */
export const WHATSAPP_MIN_STEP_GAP_MS = 4 * 60 * 60 * 1000;
/** The runner refuses a longer text: four short lines is the whole style. */
export const WHATSAPP_MAX_CHARS = 900;

/**
 * Which tag picks which WhatsApp sequence (templates/whatsapp/<key>.txt). The
 * same tags as the email sequences: the WhatsApp copy is that sequence's angle
 * said the way people talk in a chat, without a single link.
 */
export const TAG_WHATSAPP_SEQUENCE: Partial<Record<CallStatusTag, string>> = {
  'Rang out': 'rang-out',
  "Rang out but voicemail box hasn't been set up yet": 'voicemail-not-set-up',
  'Line is busy': 'line-busy',
  Voicemail: 'voicemail',
  'Hung up on me': 'hung-up',
  'Not interested': 'not-interested',
  'Has an answering service': 'answering-service',
  'Out-of-service number': 'out-of-service',
  'Has a receptionist': 'has-receptionist',
  'Has an AI': 'has-ai',
  'Voicemail is full': 'voicemail-full',
  'Stayed silent': 'stayed-silent',
};

/** Every tag a WhatsApp run can be started for, in display order. */
export const WHATSAPP_TAGS = Object.keys(TAG_WHATSAPP_SEQUENCE) as CallStatusTag[];

/**
 * The first tag in a row's Status cell that has a WhatsApp sequence: the same
 * precedence the email follow-up uses (the tag selected first wins).
 */
export function whatsappSequenceFor(
  tags: readonly string[],
): { tag: CallStatusTag; key: string } | null {
  for (const tag of tags) {
    const key = TAG_WHATSAPP_SEQUENCE[tag as CallStatusTag];
    if (key) return { tag: tag as CallStatusTag, key };
  }
  return null;
}

/**
 * The wa.me path for a number: international, digits only, no "+".
 *
 * A number already in E.164 ("+15127190123") is the easy case. A cell typed by
 * hand may hold a national number instead, so the row's country fills in the
 * missing code: 10 digits are NANP ("+1"), 11 starting with the UK trunk 0 are
 * British ("+44"), and Austria keeps its trunk 0 nationally too ("0664 123 45
 * 67" → 436641234567, "01 531 13" → 43153113). Anything that cannot be made
 * international is null, which the dashboard shows as "no usable number"
 * instead of sending into a void.
 */
export function whatsappDigits(
  raw: string | null | undefined,
  country: DialingCountry = 'US',
): string | null {
  let digits = String(raw ?? '').replace(/\D/g, '');
  // A number written with its international prefix instead of "+": 0044…
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (!digits) return null;
  // "+44 (0)20 …" loses its trunk 0 after the country code.
  if (digits.startsWith('440') && digits.length === 13) return `44${digits.slice(3)}`;
  // Already international: a country code that is not the trunk 0.
  if (!digits.startsWith('0')) {
    if (digits.length === 11 && digits.startsWith('1')) return digits; // NANP + 1
    if (digits.length === 12 && digits.startsWith('44')) return digits;
    if (digits.length === 12 && digits.startsWith('43')) return digits;
    if (digits.length === 10) return country === 'GB' ? `44${digits}` : `1${digits}`;
    if (digits.length >= 8 && digits.length <= 15) return digits;
    return null;
  }
  // A national number: the trunk 0 is not part of the international form.
  // An Austrian mobile is 0 + 10 digits starting 05/06, which no UK number is.
  if (digits.length === 11 && /^0[56]/.test(digits)) return `43${digits.slice(1)}`;
  if (digits.length === 11) return `44${digits.slice(1)}`;
  if (country === 'AT' && digits.length >= 7 && digits.length <= 12) return `43${digits.slice(1)}`;
  if (digits.length === 10) return country === 'GB' ? `44${digits}` : `1${digits}`;
  return null;
}

/** "https://wa.me/15127190123" — the link a row's cell holds and the phone opens. */
export function waLink(
  raw: string | null | undefined,
  country: DialingCountry = 'US',
): string | null {
  const digits = whatsappDigits(raw, country);
  return digits ? `https://wa.me/${digits}` : null;
}

/** The same link with the message prefilled, which is how the A20e opens a chat. */
export function waLinkWithText(
  raw: string | null | undefined,
  text: string,
  country: 'US' | 'GB' = 'US',
): string | null {
  const link = waLink(raw, country);
  return link ? `${link}?text=${encodeURIComponent(text.slice(0, WHATSAPP_MAX_CHARS))}` : null;
}

/** The international digits a link points at, or null when it is not one. */
export function whatsappLinkNumber(link: string | null | undefined): string | null {
  const match = /^https:\/\/wa\.me\/(\d{8,15})(?:[?#].*)?$/.exec(String(link ?? '').trim());
  return match ? match[1]! : null;
}

/**
 * Why a link cannot be sent, or null when it can. The dashboard shows this next
 * to a row's number, and the runner refuses anything it does not pass.
 */
export function whatsappLinkProblem(link: string | null | undefined): string | null {
  const text = String(link ?? '').trim();
  if (!text) return 'no link';
  if (!text.startsWith('https://wa.me/')) return 'not a wa.me link';
  const path = text.slice('https://wa.me/'.length).split(/[?#]/)[0] ?? '';
  if (path.includes('+')) return 'the + is not accepted in a wa.me link';
  if (!/^\d+$/.test(path)) return 'the number must be digits only (no +, spaces or dashes)';
  if (path.startsWith('0')) return 'a wa.me number starts with its country code, never 0';
  if (path.length < 8 || path.length > 15) return 'that is not a complete international number';
  return null;
}

/** SENDING: leased to the phone. SENT: verified on the phone. SENT_UNVERIFIED: Send
 * was tapped but the message was not seen in the thread afterwards. */
export type WhatsAppThreadStatus =
  | 'PENDING'
  | 'SENDING'
  | 'SENT'
  | 'SENT_UNVERIFIED'
  | 'REPLIED'
  | 'NOT_ON_WHATSAPP'
  | 'INVALID_NUMBER'
  | 'HELD'
  | 'FAILED';

export const WHATSAPP_THREAD_STATUSES: readonly WhatsAppThreadStatus[] = [
  'PENDING',
  'SENDING',
  'SENT',
  'SENT_UNVERIFIED',
  'REPLIED',
  'NOT_ON_WHATSAPP',
  'INVALID_NUMBER',
  'HELD',
  'FAILED',
];

/** Statuses after which that number is never messaged again by this run. */
export const WHATSAPP_TERMINAL: readonly WhatsAppThreadStatus[] = [
  'SENT_UNVERIFIED',
  'REPLIED',
  'NOT_ON_WHATSAPP',
  'INVALID_NUMBER',
];

export type WhatsAppRunStatus = 'RUNNING' | 'PAUSED' | 'DONE' | 'CANCELLED';

/** "1 day 2 h" / "3 h" / "now": how far off a step is, for the dashboard. */
export function whatsappWaitLabel(iso: string | null, now = Date.now()): string {
  if (!iso) return 'now';
  const ms = Date.parse(iso) - now;
  if (!Number.isFinite(ms) || ms <= 60_000) return 'now';
  const minutes = Math.round(ms / 60_000);
  if (minutes < 90) return `${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 36) return `${hours} h`;
  return `${Math.round(hours / 24)} days`;
}
