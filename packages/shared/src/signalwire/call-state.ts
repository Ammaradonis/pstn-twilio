import type { SignalwireCallStatus, SignalwireEventSource } from './types';

/**
 * The SignalWire call lifecycle as a pure function.
 *
 * The API stores `status`, `statusRank` and `statusSource` on each call row and applies a
 * decision from `decideSignalwireTransition` with a compare-and-set, so two concurrent
 * events cannot both win. Keeping the rules here (not in a service) is what lets them be
 * tested exhaustively.
 *
 *   CREATED ─► AUTHORIZED ─► INITIATED ─► RINGING ─► EARLY_MEDIA ─► IN_PROGRESS ⇄ ON_HOLD
 *        └──────────┴────────────┴───────────┴────────────┴──────────────┴──► terminal
 *
 * Rules:
 *  1. Ranks only move forward. A late RINGING after IN_PROGRESS is recorded and ignored.
 *  2. IN_PROGRESS and ON_HOLD share a rank and may alternate (hold/resume).
 *  3. A terminal status never moves back to a live one.
 *  4. Terminal → terminal is a CORRECTION, allowed only from a strictly more
 *     authoritative source (a browser's "failed" can be corrected by the switch's CDR;
 *     the CDR cannot be overridden by anything).
 *  5. Once answered, a call can only end as COMPLETED (or FAILED from an authoritative
 *     source, e.g. a media timeout after answer). A late BUSY / NO_ANSWER / REJECTED /
 *     CANCELED cannot turn an answered call into a missed one.
 *  6. EARLY_MEDIA is never an answer: `answeredAt` is set only on IN_PROGRESS.
 */

export const SIGNALWIRE_STATUS_RANK: Record<SignalwireCallStatus, number> = {
  CREATED: 0,
  AUTHORIZED: 1,
  INITIATED: 2,
  RINGING: 3,
  EARLY_MEDIA: 4,
  IN_PROGRESS: 5,
  ON_HOLD: 5,
  COMPLETED: 9,
  BUSY: 9,
  FAILED: 9,
  NO_ANSWER: 9,
  CANCELED: 9,
  REJECTED: 9,
};

export const SIGNALWIRE_SOURCE_AUTHORITY: Record<SignalwireEventSource, number> = {
  CDR: 5,
  FREESWITCH: 4,
  PROVIDER: 4,
  WATCHDOG: 3,
  API: 2,
  DEVICE: 1,
};

const TERMINAL: ReadonlySet<SignalwireCallStatus> = new Set([
  'COMPLETED',
  'BUSY',
  'FAILED',
  'NO_ANSWER',
  'CANCELED',
  'REJECTED',
]);

/** Outcomes that mean "nobody talked". Refused for a call that was answered. */
const UNANSWERED_OUTCOMES: ReadonlySet<SignalwireCallStatus> = new Set([
  'BUSY',
  'NO_ANSWER',
  'CANCELED',
  'REJECTED',
]);

export function isSignalwireTerminal(status: SignalwireCallStatus): boolean {
  return TERMINAL.has(status);
}

export interface SignalwireCallSnapshot {
  status: SignalwireCallStatus;
  statusSource: SignalwireEventSource;
  answeredAt: Date | string | null;
}

export type SignalwireTransitionDecision =
  | {
      apply: true;
      status: SignalwireCallStatus;
      /** Set when this transition is the moment of answer. */
      setsAnsweredAt: boolean;
      /** Set when this transition ends the call. */
      setsEndedAt: boolean;
      /** True when an earlier terminal status is being corrected. */
      correction: boolean;
    }
  | { apply: false; reason: string };

export function decideSignalwireTransition(
  current: SignalwireCallSnapshot,
  next: SignalwireCallStatus,
  source: SignalwireEventSource,
): SignalwireTransitionDecision {
  const answered =
    current.answeredAt != null || current.status === 'IN_PROGRESS' || current.status === 'ON_HOLD';

  // Rule 5: an answered call cannot end as an unanswered outcome; it ended normally.
  let target = next;
  if (answered && UNANSWERED_OUTCOMES.has(next)) target = 'COMPLETED';

  if (current.status === target) return { apply: false, reason: 'duplicate_status' };

  const fromTerminal = isSignalwireTerminal(current.status);
  const toTerminal = isSignalwireTerminal(target);

  if (fromTerminal) {
    if (!toTerminal) return { apply: false, reason: 'terminal_is_final' };
    const authorityNow = SIGNALWIRE_SOURCE_AUTHORITY[current.statusSource];
    const authorityNext = SIGNALWIRE_SOURCE_AUTHORITY[source];
    if (authorityNext <= authorityNow)
      return { apply: false, reason: 'terminal_from_equal_or_lower_authority' };
    // A correction may not make an answered call look unanswered (handled above) and
    // may not "un-answer" a COMPLETED call into FAILED unless it came from the switch.
    if (
      current.status === 'COMPLETED' &&
      answered &&
      target === 'FAILED' &&
      authorityNext < SIGNALWIRE_SOURCE_AUTHORITY.FREESWITCH
    ) {
      return { apply: false, reason: 'answered_call_kept_completed' };
    }
    return {
      apply: true,
      status: target,
      setsAnsweredAt: false,
      setsEndedAt: false,
      correction: true,
    };
  }

  if (toTerminal) {
    return {
      apply: true,
      status: target,
      setsAnsweredAt: false,
      setsEndedAt: true,
      correction: false,
    };
  }

  const rankNow = SIGNALWIRE_STATUS_RANK[current.status];
  const rankNext = SIGNALWIRE_STATUS_RANK[target];
  const holdToggle =
    (current.status === 'IN_PROGRESS' && target === 'ON_HOLD') ||
    (current.status === 'ON_HOLD' && target === 'IN_PROGRESS');
  if (!holdToggle && rankNext <= rankNow) return { apply: false, reason: 'stale_or_backwards' };
  // A browser may not claim ON_HOLD on a call nobody answered.
  if (target === 'ON_HOLD' && !answered) return { apply: false, reason: 'hold_before_answer' };

  return {
    apply: true,
    status: target,
    setsAnsweredAt: target === 'IN_PROGRESS' && current.answeredAt == null,
    setsEndedAt: false,
    correction: false,
  };
}

/**
 * Maps a FreeSWITCH CDR to a terminal status.
 *
 * `billsec > 0` is the switch's own statement that the call was answered (it counts from
 * answer), so it wins over any hangup cause. Without it the hangup cause and the SIP code
 * decide between busy, no answer, cancel, reject and failure.
 */
export function signalwireStatusFromCdr(input: {
  billsec: number | null;
  hangupCause: string | null;
  sipCode: number | null;
  answered: boolean;
}): SignalwireCallStatus {
  if ((input.billsec ?? 0) > 0 || input.answered) return 'COMPLETED';
  const cause = (input.hangupCause ?? '').toUpperCase();
  const code = input.sipCode ?? 0;
  if (cause === 'USER_BUSY' || code === 486 || code === 600) return 'BUSY';
  if (cause === 'ORIGINATOR_CANCEL' || code === 487) return 'CANCELED';
  if (
    cause === 'NO_ANSWER' ||
    cause === 'NO_USER_RESPONSE' ||
    cause === 'ALLOTTED_TIMEOUT' ||
    code === 480 ||
    code === 408
  ) {
    return 'NO_ANSWER';
  }
  if (cause === 'CALL_REJECTED' || code === 603 || code === 403) return 'REJECTED';
  if (cause === 'NORMAL_CLEARING' && code === 0) return 'CANCELED';
  return 'FAILED';
}
