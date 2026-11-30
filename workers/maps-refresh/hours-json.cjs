'use strict';
// The U.S. Conquest `jsonOpeningHours` column: a school's opening hours as JSON,
// for code to read (the email sequences), where `openingTimes` is for people.
//
//   {"mon":["16:00-21:00"],"tue":["16:00-21:00"],"wed":["16:00-21:00"],
//    "thu":["16:00-21:00"],"fri":["16:00-20:00"],"sat":["09:00-12:00"],"sun":[],
//    "source":"google","updated":"2026-11-30"}
//
// - A day with [] is closed. A missing day wasn't listed, or Maps showed holiday
//   hours for it that week; it is unknown, not closed.
// - Times are the school's local time, 24-hour. "00:00-24:00" is open all day.
//   A day can have several ranges ("09:00-11:00", "16:00-21:00").
// - source: "google" = the school's Google Business Profile, the same listing
//   Google Search shows (read off the Maps panel). "website" = the school's own
//   site (schema.org data or its "Hours" block).
// - updated: when these hours were first written. Unchanged hours keep the date.
//
// The API reads the same format: apps/api/src/sheets/opening-hours.ts.

const { minutes } = require('./hours.cjs');

const KEYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const SHORT = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
/** Fewer listed days than this is a fragment (one day off a page), not a week. */
const MIN_DAYS = 3;

function hhmm(total) {
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

/** "4–9 PM" -> [960, 1260]; "9 AM–12 PM"; "6 PM–12 AM" -> [1080, 1440]; "open 24 hours" -> [0, 1440]. */
function parseRange(text) {
  const t = String(text || '').trim();
  if (/^open 24 hours$/i.test(t)) return [0, 1440];
  const m = t.match(/^(.+?)\s*[–—-]\s*(.+)$/);
  if (!m) return null;
  const closeText = m[2].trim();
  const hint = (closeText.match(/([ap])\.?m\.?$/i) || [])[1] || '';
  const open = minutes(m[1], hint.toLowerCase());
  let close = minutes(closeText);
  if (open === null || close === null) return null;
  if (close === 0 && open > 0) close = 1440; // closes at midnight
  if (close <= open) return null; // overnight or a typo: not written as hours
  return [open, close];
}

/**
 * An openingTimes line ("Mon–Thu 4–9 PM; Fri 4–8 PM; Sun closed") as
 * { mon: [[960, 1260]], …, sun: [] }. Holiday and unreadable days are left out.
 */
function parseLine(line) {
  const week = {};
  for (const part of String(line || '').split(';')) {
    const m = part
      .trim()
      .match(
        /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)(?:\s*[–—-]\s*(Mon|Tue|Wed|Thu|Fri|Sat|Sun))?\s+(.+)$/i,
      );
    if (!m) continue;
    const start = SHORT.findIndex((d) => d.toLowerCase() === m[1].toLowerCase());
    const end = m[2] ? SHORT.findIndex((d) => d.toLowerCase() === m[2].toLowerCase()) : start;
    if (end < start) continue;
    const value = m[3].trim();
    if (/holiday/i.test(value)) continue;
    let ranges;
    if (/^closed$/i.test(value)) ranges = [];
    else {
      ranges = value.split(',').map(parseRange);
      if (ranges.some((r) => r === null)) continue;
      ranges.sort((a, b) => a[0] - b[0]);
    }
    for (let i = start; i <= end; i += 1) week[KEYS[i]] = ranges;
  }
  return week;
}

/** True when a week is worth writing: enough listed days, and not every one closed. */
function usable(week) {
  const days = KEYS.filter((k) => Array.isArray(week[k]));
  return days.length >= MIN_DAYS && days.some((k) => week[k].length > 0);
}

/** The week as the cell's JSON text, or '' when it isn't usable. */
function toJson(week, { source, updated }) {
  if (!usable(week)) return '';
  const out = {};
  for (const k of KEYS) {
    if (Array.isArray(week[k])) out[k] = week[k].map(([o, c]) => `${hhmm(o)}-${hhmm(c)}`);
  }
  out.source = source;
  out.updated = updated;
  return JSON.stringify(out);
}

/** A cell's JSON back to { week, source, updated }, or null if it isn't ours. */
function fromJson(text) {
  let raw;
  try {
    raw = JSON.parse(String(text || ''));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const week = {};
  for (const k of KEYS) {
    if (!Array.isArray(raw[k])) continue;
    const ranges = raw[k].map((r) => {
      const m = String(r).match(/^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/);
      return m ? [Number(m[1]) * 60 + Number(m[2]), Number(m[3]) * 60 + Number(m[4])] : null;
    });
    if (ranges.some((r) => r === null)) return null;
    week[k] = ranges;
  }
  return { week, source: String(raw.source || ''), updated: String(raw.updated || '') };
}

/** Same days and same ranges (source and date aside). */
function sameWeek(a, b) {
  return KEYS.every((k) => JSON.stringify(a?.[k] ?? null) === JSON.stringify(b?.[k] ?? null));
}

/**
 * The cell to write for a school, given what's in it now and the hours found:
 * '' or null means "leave the cell alone". Hours already in the cell keep their
 * date; a found week only replaces them when it differs (or the source does).
 */
function nextCell(current, found, today) {
  if (!found || !usable(found.week)) return null;
  const old = fromJson(current);
  if (old && sameWeek(old.week, found.week) && old.source === found.source) return null;
  const updated = old && sameWeek(old.week, found.week) ? old.updated || today : today;
  return toJson(found.week, { source: found.source, updated });
}

module.exports = {
  KEYS,
  MIN_DAYS,
  parseRange,
  parseLine,
  usable,
  toJson,
  fromJson,
  sameWeek,
  nextCell,
};
