/**
 * The Magenta line's call log, in this browser.
 *
 * A `tel:` call happens in the iPhone's Phone app, so nothing reports its start, its
 * answer or its end back to this page. What the page does know is the moment it handed
 * the number over and the moment the user came back — the time away is the best length
 * estimate a browser can have — and the statuses the user picks in the post-call panel,
 * which are the same ones that go into the Google Sheet row.
 *
 * Kept in localStorage: no server, no migration, no per-device sync. The sheet the
 * statuses are pushed to is the shared record; this log feeds Recall, the "dialed
 * before" warning, the Outbound performance card and the History page.
 */

import type { CallStatus, CallStatusTag } from '@pstn-twilio/shared';

import type { DialHistoryCall } from '../../lib/dial-history';

export interface MagentaCall {
  id: string;
  /** E.164 dialled. */
  destinationE164: string;
  /** E.164 of the Magenta line that placed it. */
  callerE164: string;
  /** When the tel: link was handed to the phone app. */
  dialedAt: string;
  /** When the user came back (null while the call is still open). */
  endedAt: string | null;
  /** Seconds between dialling and coming back: a length estimate, not a measurement. */
  estimatedSeconds: number;
  status: CallStatus;
  /** "estimate" from the time away, "statuses" once the user said how it went. */
  statusSource: 'estimate' | 'statuses';
  /** The post-call statuses, in the order they were chosen. */
  statuses: CallStatusTag[];
}

const CALLS_STORAGE_KEY = 'magenta.calls';
/** A tab left open for days must not become a week-long call. */
const MAX_ESTIMATE_SECONDS = 6 * 60 * 60;
const MAX_CALLS = 500;

/** The status each post-call status stands for. The first one chosen wins. */
const STATUS_OF_TAG: Record<CallStatusTag, CallStatus> = {
  // The job-portal tag: somebody picked up, so the call is worth logging as done.
  'Spoke with someone': 'COMPLETED',
  'Booked a demo': 'COMPLETED',
  'Not interested': 'COMPLETED',
  'Hung up on me': 'COMPLETED',
  'Stayed silent': 'COMPLETED',
  'Has an answering service': 'COMPLETED',
  'Has a receptionist': 'COMPLETED',
  'Has an AI': 'COMPLETED',
  'Handles calls himself': 'COMPLETED',
  'Not available': 'COMPLETED',
  'Line is busy': 'BUSY',
  'Rang out': 'NO_ANSWER',
  "Rang out but voicemail box hasn't been set up yet": 'NO_ANSWER',
  Voicemail: 'NO_ANSWER',
  'Voicemail is full': 'NO_ANSWER',
  'Out-of-service number': 'FAILED',
};

/** How the call went, from the statuses the user chose; null when none says. */
export function statusFromStatuses(statuses: readonly CallStatusTag[]): CallStatus | null {
  for (const status of statuses) {
    const mapped = STATUS_OF_TAG[status];
    if (mapped) return mapped;
  }
  return null;
}

/**
 * How the call went, from the time spent away. A minute on the line is a conversation;
 * a few seconds is ringing, a mailbox, or a refusal.
 */
export function estimateStatus(seconds: number): CallStatus {
  return seconds >= 8 ? 'COMPLETED' : 'NO_ANSWER';
}

function readRaw(): MagentaCall[] {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(CALLS_STORAGE_KEY) ?? '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (call): call is MagentaCall =>
        Boolean(call) &&
        typeof call.id === 'string' &&
        typeof call.destinationE164 === 'string' &&
        typeof call.dialedAt === 'string',
    );
  } catch {
    return [];
  }
}

function writeRaw(calls: MagentaCall[]): void {
  try {
    window.localStorage.setItem(CALLS_STORAGE_KEY, JSON.stringify(calls.slice(0, MAX_CALLS)));
  } catch {
    /* private mode or full storage: the log lasts until the page closes */
  }
}

/** Newest first. */
export function readCalls(): MagentaCall[] {
  return readRaw().sort((a, b) => Date.parse(b.dialedAt) - Date.parse(a.dialedAt));
}

export function readCall(id: string): MagentaCall | null {
  return readRaw().find((call) => call.id === id) ?? null;
}

export function appendCall(call: MagentaCall): void {
  writeRaw([call, ...readRaw().filter((existing) => existing.id !== call.id)]);
}

export function updateCall(
  id: string,
  patch: Partial<Omit<MagentaCall, 'id'>>,
): MagentaCall | null {
  let updated: MagentaCall | null = null;
  const calls = readRaw().map((call) => {
    if (call.id !== id) return call;
    updated = { ...call, ...patch };
    return updated;
  });
  if (updated) writeRaw(calls);
  return updated;
}

export function removeCall(id: string): void {
  writeRaw(readRaw().filter((call) => call.id !== id));
}

export function clearCalls(): void {
  writeRaw([]);
}

/** The newest call to this number, optionally the one that ended nearest a given time. */
export function findLatestCall(destinationE164: string, nearEndedAt?: string): MagentaCall | null {
  const matches = readCalls().filter((call) => call.destinationE164 === destinationE164);
  if (matches.length === 0) return null;
  const near = nearEndedAt ? Date.parse(nearEndedAt) : Number.NaN;
  if (Number.isNaN(near)) return matches[0]!;
  // The panel is dismissed and re-opened across reloads; the nearest hangup time picks
  // the record of *that* call, not of the same number days earlier.
  return matches.reduce((best, call) => {
    const bestAt = Date.parse(best.endedAt ?? best.dialedAt);
    const callAt = Date.parse(call.endedAt ?? call.dialedAt);
    return Math.abs(callAt - near) < Math.abs(bestAt - near) ? call : best;
  }, matches[0]!);
}

/** The log in the shape the shared Outbound performance card reads. */
export function toDialHistoryCalls(calls: MagentaCall[]): DialHistoryCall[] {
  return calls.map((call) => ({
    id: call.id,
    destinationE164: call.destinationE164,
    createdAt: call.dialedAt,
    startedAt: call.dialedAt,
    answeredAt: call.status === 'COMPLETED' && call.endedAt ? call.endedAt : null,
    durationSeconds: call.endedAt ? call.estimatedSeconds : null,
    status: call.status,
  }));
}

/** Closes a call that is still open, e.g. the one a reload left behind. */
export function closeCall(id: string, endedAt = new Date()): MagentaCall | null {
  const call = readCall(id);
  if (!call) return null;
  const elapsed = Math.round((endedAt.getTime() - Date.parse(call.dialedAt)) / 1000);
  const estimatedSeconds = Math.max(0, Math.min(MAX_ESTIMATE_SECONDS, elapsed));
  return updateCall(id, {
    endedAt: endedAt.toISOString(),
    estimatedSeconds,
    status: call.statusSource === 'statuses' ? call.status : estimateStatus(estimatedSeconds),
  });
}

/** The longest a call may be estimated at, exported for the timer that shows it. */
export { MAX_ESTIMATE_SECONDS };
