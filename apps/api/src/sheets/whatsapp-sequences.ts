/**
 * WhatsApp DM sequences: four messages per call status, written in
 * apps/api/templates/whatsapp/<status key>.txt. Each one is the email sequence
 * for that tag paraphrased into a chat: the same angle and the same honesty,
 * said the way a person writes a WhatsApp message.
 *
 * Three rules hold for every template, and `templateProblems` enforces them:
 *   - no links at all (no url, no domain, not even matboss.online): the demo
 *     phone number is the proof, and a link in a cold DM reads as spam;
 *   - the four DMs are short — a chat is read between classes, not at a desk;
 *   - every variable is one this API can fill, because a half-filled message is
 *     worse than no message.
 *
 * File format: "STATUS: …", then blocks separated by a line of "=" signs, each
 * "DM <n>" and the text. Plain punctuation is on purpose; the copy is written
 * the way the school owner talks.
 */

import { existsSync, readFileSync } from 'fs';
import { join } from 'path';

import {
  WHATSAPP_SEQUENCE_LENGTH,
  WHATSAPP_STEP_HOURS,
  type WhatsAppDmDto,
} from '@pstn-twilio/shared';

import type { Region } from './follow-up-sequences';
import { DEMO_NUMBERS } from './follow-up-sequences';
import { HOURS_VARIABLES } from './opening-hours';

/** Variables a WhatsApp template may use; a name outside this list is a bug. */
export const WHATSAPP_VARIABLES = [
  'greeting',
  'school_name',
  'rating',
  'review_count',
  'category',
  'street',
  'city',
  'state',
  'called_number',
  'my_number',
  'call_time',
  'call_note',
  'programme',
  'demo_number',
  ...HOURS_VARIABLES,
] as const;
export type WhatsAppVariable = (typeof WHATSAPP_VARIABLES)[number];
export type WhatsAppVars = Record<WhatsAppVariable, string>;

/**
 * Variables a school may genuinely have nothing for. These are the only ones
 * allowed to be empty: the line that uses one is left out rather than sending
 * "call my demo on ." — which is why the CTA lines only use the required ones.
 */
const OPTIONAL_VARIABLES = new Set<WhatsAppVariable>([
  'call_note',
  'street',
  'city',
  'state',
  'rating',
  'review_count',
  'programme',
  ...HOURS_VARIABLES,
]);

/** Optional facts worth telling the dashboard the row has none of. */
const REPORT_EMPTY = new Set<WhatsAppVariable>([
  'rating',
  'review_count',
  'programme',
  ...HOURS_VARIABLES,
]);

export interface WhatsAppDm {
  step: number;
  body: string;
}

// dist/main.js runs from /app in the image (templates copied to /app/templates)
// and from apps/api in development.
const WHATSAPP_DIRS = [
  join(process.cwd(), 'templates', 'whatsapp'),
  join(process.cwd(), 'apps', 'api', 'templates', 'whatsapp'),
  join(__dirname, '..', '..', 'templates', 'whatsapp'),
];

const cache = new Map<string, WhatsAppDm[]>();

export function whatsappDir(): string | null {
  return WHATSAPP_DIRS.find((dir) => existsSync(join(dir, 'rang-out.txt'))) ?? null;
}

export function hasWhatsAppSequence(key: string): boolean {
  const dir = whatsappDir();
  return Boolean(dir && /^[a-z-]+$/.test(key) && existsSync(join(dir, `${key}.txt`)));
}

/** The four DMs for a status key such as "rang-out". */
export function loadWhatsAppSequence(key: string): WhatsAppDm[] {
  const cached = cache.get(key);
  if (cached) return cached;
  const dir = whatsappDir();
  if (!dir) throw new Error('WhatsApp sequences are missing from the API build.');
  if (!hasWhatsAppSequence(key)) throw new Error(`No WhatsApp sequence for "${key}".`);
  const messages = parseWhatsAppSequence(readFileSync(join(dir, `${key}.txt`), 'utf8'));
  if (messages.length !== WHATSAPP_SEQUENCE_LENGTH) {
    throw new Error(
      `WhatsApp sequence "${key}" has ${messages.length} DMs, expected ${WHATSAPP_SEQUENCE_LENGTH}.`,
    );
  }
  cache.set(key, messages);
  return messages;
}

export function parseWhatsAppSequence(raw: string): WhatsAppDm[] {
  const blocks = raw.replace(/\r\n/g, '\n').split(/\n={5,}\n/);
  const messages: WhatsAppDm[] = [];
  for (const block of blocks) {
    const match = /^\s*DM\s+(\d+)\s*\n([\s\S]*)$/i.exec(block);
    if (!match) continue;
    messages.push({ step: Number(match[1]), body: match[2]!.trim() });
  }
  return messages.sort((a, b) => a.step - b.step);
}

// A link of any shape, including a bare domain: the copy carries none, and a
// URL in a cold DM is what makes it read as a broadcast.
const LINK =
  /\b(?:https?:\/\/|www\.)\S+|\b[a-z0-9][a-z0-9-]{1,62}\.(?:com|net|org|online|co|io|uk|link|site|app|us|biz|info)\b/i;

/** Anything wrong with one template body, in the words the dashboard shows. */
export function dmProblems(body: string): string[] {
  const problems: string[] = [];
  const link = LINK.exec(body);
  if (link) problems.push(`contains a link (${link[0].slice(0, 40)}): WhatsApp DMs carry none`);
  for (const match of body.matchAll(/\{\{(\w+)\}\}/g)) {
    const name = match[1]!;
    if (!(WHATSAPP_VARIABLES as readonly string[]).includes(name)) {
      problems.push(`unknown variable {{${name}}}`);
    }
  }
  return problems;
}

/** Every problem in a tag's sequence, for the dashboard and for tests. */
export function templateProblems(key: string): string[] {
  const problems: string[] = [];
  for (const dm of loadWhatsAppSequence(key)) {
    for (const problem of dmProblems(dm.body)) problems.push(`DM ${dm.step}: ${problem}`);
    if (!dm.body.trim()) problems.push(`DM ${dm.step}: empty`);
  }
  return problems;
}

/**
 * Fills one DM. Returns null when it needs a variable this school has no value
 * for (an unknown one throws: that is a template bug, not a missing fact).
 */
export function renderWhatsAppDm(
  dm: WhatsAppDm,
  vars: WhatsAppVars,
  region: Region,
): string | null {
  for (const name of [...dm.body.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]!)) {
    if (!(WHATSAPP_VARIABLES as readonly string[]).includes(name)) {
      throw new Error(`Unknown variable {{${name}}} in WhatsApp DM ${dm.step}.`);
    }
    if (
      !vars[name as WhatsAppVariable]?.trim() &&
      !OPTIONAL_VARIABLES.has(name as WhatsAppVariable)
    ) {
      return null;
    }
  }
  const fill = (text: string) =>
    text
      .replace(/\{\{(\w+)\}\}/g, (_, name: WhatsAppVariable) => vars[name]?.trim() ?? '')
      .split(DEMO_NUMBERS.US)
      .join(DEMO_NUMBERS[region]);
  const empty = (name: string) =>
    OPTIONAL_VARIABLES.has(name as WhatsAppVariable) && !vars[name as WhatsAppVariable]?.trim();
  const kept = dm.body
    .split('\n')
    .filter((line) => ![...line.matchAll(/\{\{(\w+)\}\}/g)].some((m) => empty(m[1]!)))
    .join('\n');
  const body = fill(kept)
    // A dropped line leaves a gap; close it.
    .replace(/\n[ \t]*\n(?:[ \t]*\n)+/g, '\n\n')
    .replace(/[ \t]+\n/g, '\n')
    .trim();
  return body || null;
}

/** A tag's four DMs for one school, as the dashboard previews them. */
export function renderWhatsAppPreview(
  key: string,
  vars: WhatsAppVars,
  region: Region,
): WhatsAppDmDto[] {
  return loadWhatsAppSequence(key).map((dm) => {
    const body = renderWhatsAppDm(dm, vars, region) ?? '';
    const missing = [
      ...new Set(
        [...dm.body.matchAll(/\{\{(\w+)\}\}/g)]
          .map((m) => m[1]!)
          .filter(
            (name) =>
              REPORT_EMPTY.has(name as WhatsAppVariable) && !vars[name as WhatsAppVariable]?.trim(),
          ),
      ),
    ];
    return {
      step: dm.step,
      body,
      chars: body.length,
      afterHours: WHATSAPP_STEP_HOURS[dm.step - 1] ?? 0,
      missing,
    };
  });
}
