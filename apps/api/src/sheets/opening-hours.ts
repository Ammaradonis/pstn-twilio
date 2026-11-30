/**
 * A school's opening hours for the email sequences, read from its U.S. Conquest
 * row: `jsonOpeningHours` first (the format in workers/maps-refresh/hours-json.cjs),
 * else the `openingTimes` line it is made from ("Mon–Thu 4–9 PM; Fri 4–8 PM; Sun closed").
 * Not every school lists hours, so every variable here may be empty, and a
 * template line that uses an empty one is left out.
 *
 *   {{open_hours}}    "Mon thru Thu 4 to 9pm, Fri 4 to 8pm and Sat 9am to 12pm" (the copy has
 *                     no hyphens: templates/sequences read me)
 *   {{hours_source}}  "your google listing" / "your website" / "your listing"
 *   {{closed_times}}  "after 9pm and all day sunday", "after 8pm", "all weekend"
 *   {{opens_at}}      "4pm": when the school opens on weekdays, only when that's
 *                     after midday (the daytime calls nobody is there for)
 *   {{hours_line}}    a full sentence built from the above, for the Meta-ad sequence
 */

import type { RowData } from './follow-up-vars';

export const HOURS_VARIABLES = ['open_hours', 'hours_source', 'closed_times', 'opens_at'] as const;
export type HoursVariable = (typeof HOURS_VARIABLES)[number];
export type HoursVars = Record<HoursVariable, string>;

const KEYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
type DayKey = (typeof KEYS)[number];
type Range = [number, number];

const SHORT = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const LONG = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
const WEEKDAYS: readonly DayKey[] = ['mon', 'tue', 'wed', 'thu', 'fri'];
/** Fewer listed days than this is a fragment, not a week (as the worker decides). */
const MIN_DAYS = 3;

export interface OpeningWeek {
  /** [] = closed that day; a missing day is unknown. Minutes since midnight. */
  days: Partial<Record<DayKey, Range[]>>;
  /** "google", "website", or "" when only the openingTimes line was there. */
  source: string;
}

// ── Reading ─────────────────────────────────────────────────────────────────

function usable(days: OpeningWeek['days']): boolean {
  const listed = KEYS.filter((k) => Array.isArray(days[k]));
  return listed.length >= MIN_DAYS && listed.some((k) => days[k]!.length > 0);
}

/** A jsonOpeningHours cell, or null when it isn't one. */
export function parseHoursJson(text: string | undefined): OpeningWeek | null {
  let raw: unknown;
  try {
    raw = JSON.parse(String(text ?? ''));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const days: OpeningWeek['days'] = {};
  for (const k of KEYS) {
    const list = obj[k];
    if (!Array.isArray(list)) continue;
    const ranges: Range[] = [];
    for (const item of list) {
      const m = /^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/.exec(String(item));
      if (!m) return null;
      const open = Number(m[1]) * 60 + Number(m[2]);
      const close = Number(m[3]) * 60 + Number(m[4]);
      if (close <= open || close > 1440) return null;
      ranges.push([open, close]);
    }
    days[k] = ranges.sort((a, b) => a[0] - b[0]);
  }
  if (!usable(days)) return null;
  const source = typeof obj.source === 'string' ? obj.source : '';
  return { days, source };
}

/** "9 PM" / "4" with an am/pm hint / "12 AM" -> minutes since midnight, or null. */
function minutesOf(text: string, hint = ''): number | null {
  const m = /^(\d{1,2})(?::(\d{2}))?\s*([ap])?\.?m?\.?$/i.exec(text.trim());
  if (!m) return null;
  let hour = Number(m[1]);
  const minute = Number(m[2] ?? 0);
  const meridiem = (m[3] ?? hint).toLowerCase();
  if (minute > 59 || !meridiem || hour < 1 || hour > 12) return null;
  if (meridiem === 'a') hour = hour === 12 ? 0 : hour;
  else hour = hour === 12 ? 12 : hour + 12;
  return hour * 60 + minute;
}

function parseRange(text: string): Range | null {
  const t = text.trim();
  if (/^open 24 hours$/i.test(t)) return [0, 1440];
  const m = /^(.+?)\s*[–—-]\s*(.+)$/.exec(t);
  if (!m) return null;
  const hint = /([ap])\.?m\.?$/i.exec(m[2]!.trim())?.[1] ?? '';
  const open = minutesOf(m[1]!, hint);
  let close = minutesOf(m[2]!);
  if (open === null || close === null) return null;
  if (close === 0 && open > 0) close = 1440;
  return close > open ? [open, close] : null;
}

/** An openingTimes line, or null when it doesn't give a usable week. */
export function parseHoursLine(line: string | undefined): OpeningWeek | null {
  const days: OpeningWeek['days'] = {};
  for (const part of String(line ?? '').split(';')) {
    const m =
      /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)(?:\s*[–—-]\s*(Mon|Tue|Wed|Thu|Fri|Sat|Sun))?\s+(.+)$/i.exec(
        part.trim(),
      );
    if (!m) continue;
    const start = SHORT.findIndex((d) => d.toLowerCase() === m[1]!.toLowerCase());
    const end = m[2] ? SHORT.findIndex((d) => d.toLowerCase() === m[2]!.toLowerCase()) : start;
    const value = m[3]!.trim();
    if (end < start || /holiday/i.test(value)) continue;
    let ranges: Range[];
    if (/^closed$/i.test(value)) ranges = [];
    else {
      const parsed = value.split(',').map(parseRange);
      if (parsed.some((r) => r === null)) continue;
      ranges = (parsed as Range[]).sort((a, b) => a[0] - b[0]);
    }
    for (let i = start; i <= end; i++) days[KEYS[i]!] = ranges;
  }
  return usable(days) ? { days, source: '' } : null;
}

/** The row's hours: the JSON column first, then the openingTimes line. */
export function weekFromRow(row: RowData | null | undefined): OpeningWeek | null {
  if (!row) return null;
  return parseHoursJson(row.jsonopeninghours) ?? parseHoursLine(row.openingtimes);
}

/** Just the hours cells of a row (non-empty), to lay over an older snapshot. */
export function hoursCells(row: RowData | null | undefined): RowData {
  const out: RowData = {};
  if (row?.jsonopeninghours?.trim()) out.jsonopeninghours = row.jsonopeninghours;
  if (row?.openingtimes?.trim()) out.openingtimes = row.openingtimes;
  return out;
}

// ── Writing ─────────────────────────────────────────────────────────────────

/** 960 -> "4pm", 570 -> "9:30am", 720 -> "12pm", 1440 -> "midnight". */
function clock(total: number, withMeridiem = true): string {
  if (total === 1440 || total === 0) return 'midnight';
  const hour24 = Math.floor(total / 60);
  const minute = total % 60;
  const hour = hour24 % 12 === 0 ? 12 : hour24 % 12;
  const text = minute ? `${hour}:${String(minute).padStart(2, '0')}` : String(hour);
  return withMeridiem ? `${text}${hour24 < 12 ? 'am' : 'pm'}` : text;
}

/** [960, 1260] -> "4 to 9pm"; [540, 720] -> "9am to 12pm"; [0, 1440] -> "24 hours". */
function rangeText([open, close]: Range): string {
  if (open === 0 && close === 1440) return '24 hours';
  if (close === 1440) return `${clock(open)} to midnight`;
  const sameHalf = open < 720 === close < 720;
  return sameHalf
    ? `${clock(open, false)} to ${clock(close)}`
    : `${clock(open)} to ${clock(close)}`;
}

function listText(items: string[]): string {
  if (items.length <= 1) return items[0] ?? '';
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

function dayGroup(start: number, end: number): string {
  if (start === 0 && end === 6) return 'every day';
  return start === end ? SHORT[start]! : `${SHORT[start]} thru ${SHORT[end]}`;
}

function openHours(days: OpeningWeek['days']): string {
  const groups: { start: number; end: number; text: string }[] = [];
  KEYS.forEach((k, i) => {
    const ranges = days[k];
    if (!ranges?.length) return;
    const text = ranges.map(rangeText).join(' & ');
    const last = groups[groups.length - 1];
    if (last && last.text === text && last.end === i - 1) last.end = i;
    else groups.push({ start: i, end: i, text });
  });
  if (!groups.length) return '';
  if (groups.length <= 4)
    return listText(groups.map((g) => `${dayGroup(g.start, g.end)} ${g.text}`));
  // Too many different days to list: the open days, and when it's mostly evenings, that.
  const open: [number, number][] = [];
  KEYS.forEach((k, i) => {
    if (!days[k]?.length) return;
    const last = open[open.length - 1];
    if (last && last[1] === i - 1) last[1] = i;
    else open.push([i, i]);
  });
  const ranges = KEYS.flatMap((k) => days[k] ?? []);
  const evenings = ranges.filter(([o]) => o >= 15 * 60).length > ranges.length / 2;
  return `${listText(open.map(([s, e]) => dayGroup(s, e)))}${evenings ? ', mostly evenings' : ''}`;
}

/** The value most days share (ties: the later one), or null. */
function usual(values: number[]): number | null {
  if (!values.length) return null;
  const counts = new Map<number, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0]![0];
}

function closedTimes(days: OpeningWeek['days']): string {
  const parts: string[] = [];
  const weekdayCloses = WEEKDAYS.flatMap((k) => {
    const r = days[k];
    return r?.length ? [r[r.length - 1]![1]] : [];
  });
  const close = usual(weekdayCloses);
  if (close !== null && close < 1440) parts.push(`after ${clock(close)}`);
  const closed = KEYS.map((k, i) =>
    Array.isArray(days[k]) && days[k]!.length === 0 ? i : -1,
  ).filter((i) => i >= 0);
  if (closed.length && closed.length < 7) {
    if (closed.length === 2 && closed[0] === 5 && closed[1] === 6) parts.push('all weekend');
    else parts.push(`all day ${listText(closed.map((i) => LONG[i]!))}`);
  }
  return listText(parts);
}

function opensAt(days: OpeningWeek['days']): string {
  const opens = WEEKDAYS.flatMap((k) => (days[k]?.length ? [days[k]![0]![0]] : []));
  const open = usual(opens);
  return open !== null && open >= 12 * 60 && open < 1440 ? clock(open) : '';
}

function sourceText(source: string): string {
  if (source === 'google') return 'your google listing';
  if (source === 'website') return 'your website';
  return 'your listing';
}

const EMPTY: HoursVars = { open_hours: '', hours_source: '', closed_times: '', opens_at: '' };

/** The sequence variables for a school's hours; all empty when they aren't known. */
export function hoursVars(week: OpeningWeek | null): HoursVars {
  if (!week) return { ...EMPTY };
  const open = openHours(week.days);
  if (!open) return { ...EMPTY };
  return {
    open_hours: open,
    hours_source: sourceText(week.source),
    closed_times: closedTimes(week.days),
    opens_at: opensAt(week.days),
  };
}
