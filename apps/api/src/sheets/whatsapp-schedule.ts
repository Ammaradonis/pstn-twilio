/**
 * When a WhatsApp DM may go out: the local sending window, the daily and hourly
 * counters, and how long the runner has to wait before the next one.
 *
 * All of it is read in the run's own time zone (the dashboard shows and edits
 * the window in that zone), because "9am to 8pm" means nothing across four US
 * time zones. Pure functions only: the service adds the database counts.
 */

export interface SendingWindow {
  start: number;
  end: number;
}

interface Parts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const partsCache = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  const cached = partsCache.get(timeZone);
  if (cached) return cached;
  const made = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  partsCache.set(timeZone, made);
  return made;
}

/** The clock on the wall in `timeZone` for this instant. */
export function zonedParts(at: Date, timeZone: string): Parts {
  const map: Record<string, number> = {};
  for (const part of formatter(timeZone).formatToParts(at)) {
    if (part.type !== 'literal') map[part.type] = Number(part.value);
  }
  return {
    year: map.year ?? 1970,
    month: map.month ?? 1,
    day: map.day ?? 1,
    hour: map.hour ?? 0,
    minute: map.minute ?? 0,
    second: map.second ?? 0,
  };
}

/** The local hour, 0–23. */
export function localHour(at: Date, timeZone: string): number {
  return zonedParts(at, timeZone).hour;
}

function offsetMinutes(at: Date, timeZone: string): number {
  const p = zonedParts(at, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return (asUtc - at.getTime()) / 60_000;
}

/** The instant the local day began: what "today's sends" is counted from. */
export function startOfLocalDay(at: Date, timeZone: string): Date {
  const offset = offsetMinutes(at, timeZone);
  const local = new Date(at.getTime() + offset * 60_000);
  local.setUTCHours(0, 0, 0, 0);
  return new Date(local.getTime() - offset * 60_000);
}

/** The local clock time `hour:00` on the day `dayOffset` days after `at`'s local day. */
function localHourOn(at: Date, hour: number, dayOffset: number, timeZone: string): Date {
  const offset = offsetMinutes(at, timeZone);
  const local = new Date(at.getTime() + offset * 60_000);
  local.setUTCHours(hour, 0, 0, 0);
  local.setUTCDate(local.getUTCDate() + dayOffset);
  return new Date(local.getTime() - offset * 60_000);
}

/** Whether the window is open now. A window may cross midnight (20 → 6). */
export function windowOpen(at: Date, window: SendingWindow, timeZone: string): boolean {
  const hour = localHour(at, timeZone);
  const { start, end } = window;
  if (start === end) return false; // an empty window: nothing may go out
  if (start < end) return hour >= start && hour < end;
  return hour >= start || hour < end;
}

/**
 * The next instant the window opens, or null when it is open now.
 *
 * A closed window opens today (if the start hour is still ahead) or tomorrow;
 * a window that crosses midnight only ever opens at its start hour.
 */
export function nextWindowOpen(at: Date, window: SendingWindow, timeZone: string): Date | null {
  if (windowOpen(at, window, timeZone)) return null;
  const hour = localHour(at, timeZone);
  if (hour < window.start) return localHourOn(at, window.start, 0, timeZone);
  return localHourOn(at, window.start, 1, timeZone);
}

/** Seconds from `at` until the moment the window opens (0 when open). */
export function waitForWindow(at: Date, window: SendingWindow, timeZone: string): number {
  const next = nextWindowOpen(at, window, timeZone);
  return next ? Math.max(0, Math.round((next.getTime() - at.getTime()) / 1000)) : 0;
}

/**
 * Seconds until the next local midnight: when the daily limit resets.
 */
export function waitForNextDay(at: Date, timeZone: string): number {
  const tomorrow = startOfLocalDay(new Date(at.getTime() + 24 * 3600_000), timeZone);
  return Math.max(1, Math.round((tomorrow.getTime() - at.getTime()) / 1000));
}

/**
 * What the runner is told to wait for, and why: the window, the day's limit,
 * the hour's limit and the gap between two DMs all apply.
 */
export function sendingWait(input: {
  at: Date;
  timeZone: string;
  window: SendingWindow;
  gapSeconds: number;
  dailyLimit: number;
  hourlyLimit: number;
  /** DMs already verified today (local day) and in the last rolling hour. */
  sentToday: number;
  sentLastHour: number;
  /** When the previous DM went out, if any. */
  lastSentAt: Date | null;
}): { waitSeconds: number; reason: string | null } {
  const { at, timeZone, window, gapSeconds } = input;
  if (input.sentToday >= input.dailyLimit) {
    return { waitSeconds: waitForNextDay(at, timeZone), reason: "today's limit" };
  }
  if (input.sentLastHour >= input.hourlyLimit) {
    const oldest = input.lastSentAt
      ? input.lastSentAt.getTime() + 3600_000
      : at.getTime() + 3600_000;
    return {
      waitSeconds: Math.max(60, Math.round((oldest - at.getTime()) / 1000)),
      reason: "this hour's limit",
    };
  }
  if (!windowOpen(at, window, timeZone)) {
    return {
      waitSeconds: waitForWindow(at, window, timeZone),
      reason: 'outside the sending window',
    };
  }
  if (input.lastSentAt) {
    const gap = Math.round((input.lastSentAt.getTime() + gapSeconds * 1000 - at.getTime()) / 1000);
    if (gap > 0) return { waitSeconds: gap, reason: 'the gap between messages' };
  }
  return { waitSeconds: 0, reason: null };
}
