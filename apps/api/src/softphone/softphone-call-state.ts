import {
  SOFTPHONE_STATUS_RANK,
  type SoftphoneCallStatus,
  isTerminalSoftphoneStatus,
} from '@pstn-twilio/shared';

/**
 * Provider-aware call-state processing.
 *
 * FreeSWITCH does not have Twilio's callback semantics: the same call can produce
 * a bridge event, two hangup-complete events (one per leg), a JSON CDR and a
 * re-delivered batch after a bridge restart — in any order. Everything that
 * decides "what should this call's status become" lives here as pure functions so
 * the ordering rules are provable without a database or a media server.
 */

export type StatusWriteDecision =
  | { apply: true; reason: 'advance' | 'first' }
  | {
      apply: false;
      reason: 'stale' | 'already-terminal' | 'duplicate' | 'answered-call-cannot-fail';
    };

/** Terminal statuses that mean "the call never connected". */
const NEVER_CONNECTED_TERMINAL = new Set<SoftphoneCallStatus>([
  'BUSY',
  'FAILED',
  'NO_ANSWER',
  'CANCELED',
]);

/** Terminal statuses that mean "a conversation happened". */
const CONNECTED_TERMINAL = new Set<SoftphoneCallStatus>(['COMPLETED']);

export function isConnectedTerminal(status: SoftphoneCallStatus): boolean {
  return CONNECTED_TERMINAL.has(status);
}

export interface StatusWriteContext {
  /**
   * Whether the stored row already records an answer. This is the fact that
   * outranks every status rank: a call that was answered cannot later be
   * described as missed, busy or failed, no matter which order the events arrive
   * in or what the sibling leg reported.
   */
  answered: boolean;
}

/**
 * Decides whether a newly observed status may overwrite the stored one.
 *
 * Rules, in order:
 *
 *  1. A terminal status is final. Nothing overwrites it — not a later ring, not a
 *     re-delivered bridge event.
 *  2. **An answered call cannot become a failed/no-answer/busy/cancelled call.**
 *     This is the invariant the requirements call out explicitly, and it cannot be
 *     expressed by rank alone: `COMPLETED` and `NO_ANSWER` share the terminal rank,
 *     so a naive rank comparison lets a late `NO_ANSWER` overwrite a live call.
 *  3. A lower rank never overwrites a higher one.
 *  4. An identical rank is a duplicate and is dropped, except that `HELD` and
 *     `ANSWERED` share rank 3 and must be able to alternate.
 */
export function decideStatusWrite(
  current: SoftphoneCallStatus,
  next: SoftphoneCallStatus,
  context: StatusWriteContext = { answered: false },
): StatusWriteDecision {
  const currentRank = SOFTPHONE_STATUS_RANK[current];
  const nextRank = SOFTPHONE_STATUS_RANK[next];
  const wasAnswered =
    context.answered || current === 'ANSWERED' || current === 'HELD' || current === 'COMPLETED';

  if (isTerminalSoftphoneStatus(current)) {
    return { apply: false, reason: 'already-terminal' };
  }

  // Rule 2: the answered-call guard, checked before rank so that a shared
  // terminal rank cannot sneak a failure in.
  if (wasAnswered && NEVER_CONNECTED_TERMINAL.has(next)) {
    return { apply: false, reason: 'answered-call-cannot-fail' };
  }

  if (nextRank < currentRank) {
    return { apply: false, reason: 'stale' };
  }
  if (nextRank === currentRank) {
    const holdToggle =
      (current === 'ANSWERED' && next === 'HELD') || (current === 'HELD' && next === 'ANSWERED');
    if (holdToggle) return { apply: true, reason: 'advance' };
    return { apply: false, reason: 'duplicate' };
  }
  return { apply: true, reason: currentRank === 0 ? 'first' : 'advance' };
}

// ---------------------------------------------------------------------------
// The single state reducer
// ---------------------------------------------------------------------------

/**
 * The persisted facts about one call that an incoming event may change.
 * `answeredAt` and `endedAt` are *facts*, deliberately separate from `status`:
 * an event can establish that a call was answered even when it may not change the
 * status (for example an `ANSWERED` observation arriving after `COMPLETED`).
 */
export interface CallStateSnapshot {
  status: SoftphoneCallStatus;
  answeredAt: Date | null;
  endedAt: Date | null;
  sipResponseCode: number | null;
  hangupCause: string | null;
  statusRank: number;
}

export interface CallObservation {
  status: SoftphoneCallStatus;
  /** When the media server observed it. Null when the source gave no timestamp. */
  at?: Date | null;
  sipResponseCode?: number | null;
  hangupCause?: string | null;
}

export type CallWriteReason =
  | 'advance'
  | 'first'
  | 'stale'
  | 'already-terminal'
  | 'duplicate'
  | 'answered-call-cannot-fail';

export interface CallStateReduction {
  state: CallStateSnapshot;
  /** Whether the *status* changed. Facts may change even when this is false. */
  statusApplied: boolean;
  reason: CallWriteReason;
  /** True when a fact (answeredAt/endedAt) was established for the first time. */
  factRecorded: boolean;
}

/**
 * Folds one observation into a call's state.
 *
 * This is the only place a call status may change. It is pure, which is what lets
 * the ordering guarantees be tested against shuffled event streams — the exact
 * failure mode that produces "an answered call became missed".
 *
 * Key rule: establishing that a call was answered is a **fact**, and a fact is
 * never discarded because a status write was refused. `answeredAt` is set the
 * first time an ANSWERED observation is seen, whether or not the status could
 * advance. That is what makes the answer survive a late `COMPLETED`.
 *
 * A fact is only recorded when the observation carries a timestamp. An
 * untimestamped event updates the status but never invents an instant.
 */
export function reduceCallState(
  state: CallStateSnapshot,
  observation: CallObservation,
): CallStateReduction {
  const at = observation.at ?? null;
  let factRecorded = false;

  let answeredAt = state.answeredAt;
  if (observation.status === 'ANSWERED' && !answeredAt && at) {
    answeredAt = at;
    factRecorded = true;
  }

  let endedAt = state.endedAt;
  if (isTerminalSoftphoneStatus(observation.status) && !endedAt && at) {
    endedAt = at;
    factRecorded = true;
  }

  const decision = decideStatusWrite(state.status, observation.status, {
    answered: answeredAt !== null,
  });

  const nextStatus = decision.apply ? observation.status : state.status;

  return {
    state: {
      status: nextStatus,
      answeredAt,
      endedAt,
      // A failure explanation survives a later payload replacement: if this
      // observation carries no code, keep the one we already have.
      sipResponseCode: observation.sipResponseCode ?? state.sipResponseCode,
      hangupCause: observation.hangupCause ?? state.hangupCause,
      statusRank: Math.max(state.statusRank, SOFTPHONE_STATUS_RANK[nextStatus]),
    },
    statusApplied: decision.apply,
    reason: decision.apply ? decision.reason : decision.reason,
    factRecorded,
  };
}

export interface SipOutcome {
  status: SoftphoneCallStatus;
  /** Short machine code, stored on the call for filtering and alerting. */
  code: string;
  /** One sentence, addressed to the person who placed the call. */
  message: string;
}

const SIP_OUTCOMES: Record<number, SipOutcome> = {
  400: {
    status: 'FAILED',
    code: 'sip_400',
    message: 'The call request was malformed and the carrier rejected it.',
  },
  401: {
    status: 'FAILED',
    code: 'sip_401',
    message:
      'This device failed SIP authentication. Reconnect the softphone from Settings → Connection.',
  },
  403: {
    status: 'FAILED',
    code: 'sip_403',
    message:
      'The carrier refused the call. This usually means the caller ID is not owned by the account, or the destination is blocked.',
  },
  404: { status: 'FAILED', code: 'sip_404', message: 'That number does not exist.' },
  407: {
    status: 'FAILED',
    code: 'sip_407',
    message: 'This device failed SIP proxy authentication. Reconnect the softphone.',
  },
  408: { status: 'NO_ANSWER', code: 'sip_408', message: 'The destination did not answer in time.' },
  480: {
    status: 'NO_ANSWER',
    code: 'sip_480',
    message: 'The destination is temporarily unavailable.',
  },
  484: {
    status: 'FAILED',
    code: 'sip_484',
    message:
      'That number was dialled in an incomplete form. Enter a full 10-digit US/Canada number.',
  },
  486: { status: 'BUSY', code: 'sip_486', message: 'The line is busy.' },
  487: { status: 'CANCELED', code: 'sip_487', message: 'The call was cancelled.' },
  488: {
    status: 'FAILED',
    code: 'sip_488',
    message:
      'No common audio codec could be negotiated with the carrier. Nothing was said on this call.',
  },
  500: { status: 'FAILED', code: 'sip_500', message: 'The carrier reported an internal error.' },
  503: {
    status: 'FAILED',
    code: 'sip_503',
    message: 'The carrier is temporarily unavailable. Try again in a moment.',
  },
  504: {
    status: 'NO_ANSWER',
    code: 'sip_504',
    message: 'The carrier could not reach the destination in time.',
  },
  600: { status: 'BUSY', code: 'sip_600', message: 'The destination is busy on every line.' },
  603: {
    status: 'BUSY',
    code: 'sip_603',
    message:
      'The destination declined the call. Call-screening apps and carrier blocks decline rather than hang up.',
  },
  604: { status: 'FAILED', code: 'sip_604', message: 'That number does not exist.' },
};

export function outcomeForSipResponse(code: number | null | undefined): SipOutcome | null {
  if (!code) return null;
  return SIP_OUTCOMES[code] ?? null;
}

/**
 * FreeSWITCH hangup causes we can translate. The list is not exhaustive on
 * purpose: an unknown cause keeps its raw value and gets a generic sentence,
 * which is more honest than mapping everything onto "failed".
 */
const HANGUP_OUTCOMES: Record<string, SipOutcome> = {
  NORMAL_CLEARING: { status: 'COMPLETED', code: 'normal_clearing', message: 'Call ended.' },
  USER_BUSY: { status: 'BUSY', code: 'user_busy', message: 'The line was busy.' },
  NO_ANSWER: { status: 'NO_ANSWER', code: 'no_answer', message: 'Nobody answered.' },
  NO_USER_RESPONSE: { status: 'NO_ANSWER', code: 'no_user_response', message: 'Nobody answered.' },
  CALL_REJECTED: {
    status: 'BUSY',
    code: 'call_rejected',
    message: 'The call was declined by the destination.',
  },
  ORIGINATOR_CANCEL: {
    status: 'CANCELED',
    code: 'originator_cancel',
    message: 'The call was cancelled before it was answered.',
  },
  ALLOTTED_TIMEOUT: {
    status: 'COMPLETED',
    code: 'allotted_timeout',
    message: 'The call reached the maximum duration for this line and was ended.',
  },
  MEDIA_TIMEOUT: {
    status: 'COMPLETED',
    code: 'media_timeout',
    message: 'No audio was received for this call, so it was ended to prevent a runaway charge.',
  },
  RECOVERY_ON_TIMER_EXPIRE: {
    status: 'FAILED',
    code: 'recovery_on_timer_expire',
    message: 'The carrier stopped responding and the call could not be recovered.',
  },
  NORMAL_TEMPORARY_FAILURE: {
    status: 'FAILED',
    code: 'normal_temporary_failure',
    message: 'The carrier reported a temporary failure.',
  },
  DESTINATION_OUT_OF_ORDER: {
    status: 'FAILED',
    code: 'destination_out_of_order',
    message: 'The destination number is out of service.',
  },
  SUBSCRIBER_ABSENT: {
    status: 'NO_ANSWER',
    code: 'subscriber_absent',
    message: 'The destination is switched off or unreachable.',
  },
  NETWORK_OUT_OF_ORDER: {
    status: 'FAILED',
    code: 'network_out_of_order',
    message: 'The network rejected the call.',
  },
  SERVICE_UNAVAILABLE: {
    status: 'FAILED',
    code: 'service_unavailable',
    message: 'The carrier service is unavailable right now.',
  },
  INCOMPATIBLE_DESTINATION: {
    status: 'FAILED',
    code: 'incompatible_destination',
    message: 'No compatible audio codec with the carrier, so nothing was said on this call.',
  },
  NO_ROUTE_DESTINATION: {
    status: 'FAILED',
    code: 'no_route_destination',
    message: 'The carrier has no route to that destination. This line only calls US and Canada.',
  },
  GATEWAY_DOWN: {
    status: 'FAILED',
    code: 'gateway_down',
    message: 'The SIP trunk to the carrier is down. Check the provider status page.',
  },
  MANDATORY_IE_MISSING: {
    status: 'FAILED',
    code: 'mandatory_ie_missing',
    message: 'The carrier rejected a malformed call setup.',
  },
  PROTOCOL_ERROR: {
    status: 'FAILED',
    code: 'protocol_error',
    message: 'The carrier reported a signalling protocol error.',
  },
  CALL_SETUP_TIMEOUT: {
    status: 'NO_ANSWER',
    code: 'call_setup_timeout',
    message: 'The call could not be set up in time.',
  },
  PICKED_OFF: {
    status: 'CANCELED',
    code: 'picked_off',
    message: 'Another device answered this call.',
  },
  LOSE_RACE: {
    status: 'CANCELED',
    code: 'lose_race',
    message: 'Another device answered this call first.',
  },
};

export function outcomeForHangupCause(cause: string | null | undefined): SipOutcome | null {
  if (!cause) return null;
  return HANGUP_OUTCOMES[cause.toUpperCase()] ?? null;
}

/**
 * The most specific outcome available for a finished call. A SIP response code is
 * more informative than a generic hangup cause, so it wins when both are present.
 */
export function resolveCallOutcome(input: {
  status: SoftphoneCallStatus;
  sipResponseCode?: number | null;
  hangupCause?: string | null;
  answeredAt?: Date | null;
}): SipOutcome {
  if (input.answeredAt) {
    // The call was answered: its duration is the story, not the SIP code that
    // arrived later on a sibling leg.
    if (input.status === 'COMPLETED') {
      return { status: 'COMPLETED', code: 'answered', message: 'Call ended.' };
    }
    if (input.status === 'HELD') {
      return { status: 'HELD', code: 'held', message: 'Call on hold.' };
    }
    const cause = outcomeForHangupCause(input.hangupCause);
    if (cause) return cause;
    return { status: input.status, code: 'answered', message: 'Call ended.' };
  }
  return (
    outcomeForSipResponse(input.sipResponseCode) ??
    outcomeForHangupCause(input.hangupCause) ?? {
      status: input.status,
      code: 'unknown',
      message: 'The call ended without a confirmed outcome.',
    }
  );
}

// ---------------------------------------------------------------------------
// Duration and billing figures
// ---------------------------------------------------------------------------

/**
 * BulkVS does not publish its billing increment (verified: no increment or minimum
 * appears in its OpenAPI spec or FAQ pages). We therefore compute a billable figure
 * from a *configurable* increment and treat it as our own estimate, clearly labelled
 * as such, and reconcile it against the carrier's CDR. The proposed six-second
 * increment in the requirements document is used only as the default assumption,
 * never as a fact.
 */
export const DEFAULT_BILLING_INCREMENT_SECONDS = 6;

export function billableSecondsFor(
  durationSeconds: number | null,
  incrementSeconds: number = DEFAULT_BILLING_INCREMENT_SECONDS,
): number | null {
  if (durationSeconds === null || durationSeconds < 0) return null;
  if (durationSeconds === 0) return 0;
  const increment = incrementSeconds > 0 ? incrementSeconds : DEFAULT_BILLING_INCREMENT_SECONDS;
  return Math.ceil(durationSeconds / increment) * increment;
}

export function durationBetween(
  startedAt: Date | null | undefined,
  endedAt: Date | null | undefined,
): number | null {
  if (!startedAt || !endedAt) return null;
  const ms = endedAt.getTime() - startedAt.getTime();
  if (!Number.isFinite(ms) || ms < 0) return null;
  return Math.round(ms / 1000);
}

/**
 * The call's duration is measured from the answer, and only the leg that answered
 * may set it. A B-leg hangup cause explains a failure but never supplies duration
 * for a call that was answered on a different leg.
 */
export function answeredDuration(
  answeredAt: Date | null | undefined,
  endedAt: Date | null | undefined,
): number | null {
  return durationBetween(answeredAt, endedAt);
}
