import { describe, expect, it } from 'vitest';

import type { CallStateSnapshot } from './softphone-call-state';
import {
  answeredDuration,
  billableSecondsFor,
  decideStatusWrite,
  durationBetween,
  outcomeForHangupCause,
  outcomeForSipResponse,
  reduceCallState,
  resolveCallOutcome,
} from './softphone-call-state';

describe('decideStatusWrite — terminal states cannot be overwritten', () => {
  const terminal = ['COMPLETED', 'BUSY', 'FAILED', 'NO_ANSWER', 'CANCELED'] as const;

  it.each(terminal)('refuses to leave terminal status %s', (current) => {
    for (const next of ['INITIATED', 'RINGING', 'ANSWERED', 'FAILED', 'BUSY'] as const) {
      const decision = decideStatusWrite(current, next);
      expect(decision.apply).toBe(false);
      if (!decision.apply) expect(decision.reason).toBe('already-terminal');
    }
  });

  it('an answered call never becomes missed when an older failure event arrives', () => {
    // This is the exact scenario the requirements call out. Rank alone is not
    // enough: COMPLETED and NO_ANSWER are both terminal, so the answered-call
    // guard has to act before the rank comparison.
    for (const failure of ['NO_ANSWER', 'BUSY', 'FAILED', 'CANCELED'] as const) {
      const decision = decideStatusWrite('ANSWERED', failure);
      expect(decision.apply).toBe(false);
      if (!decision.apply) expect(decision.reason).toBe('answered-call-cannot-fail');
    }
  });

  it('honours an answeredAt on the row even when the status has not advanced yet', () => {
    const decision = decideStatusWrite('RINGING', 'NO_ANSWER', { answered: true });
    expect(decision.apply).toBe(false);
    if (!decision.apply) expect(decision.reason).toBe('answered-call-cannot-fail');
  });

  it('lets an unanswered call take any terminal failure status', () => {
    for (const failure of ['NO_ANSWER', 'BUSY', 'FAILED', 'CANCELED'] as const) {
      expect(decideStatusWrite('RINGING', failure).apply).toBe(true);
    }
  });

  it('a completed call never becomes answered again from a re-delivered event', () => {
    const decision = decideStatusWrite('COMPLETED', 'ANSWERED');
    expect(decision.apply).toBe(false);
  });
});

describe('decideStatusWrite — monotonic progression', () => {
  it('advances INITIATED -> RINGING -> ANSWERED -> COMPLETED', () => {
    expect(decideStatusWrite('INITIATED', 'RINGING').apply).toBe(true);
    expect(decideStatusWrite('RINGING', 'ANSWERED').apply).toBe(true);
    expect(decideStatusWrite('ANSWERED', 'COMPLETED').apply).toBe(true);
  });

  it('drops a duplicate write at the same rank', () => {
    expect(decideStatusWrite('RINGING', 'RINGING').apply).toBe(false);
    expect(decideStatusWrite('ANSWERED', 'ANSWERED').apply).toBe(false);
    expect(decideStatusWrite('COMPLETED', 'COMPLETED').apply).toBe(false);
  });

  it('allows the ANSWERED <-> HELD toggle, which shares a rank', () => {
    const hold = decideStatusWrite('ANSWERED', 'HELD');
    expect(hold.apply).toBe(true);
    const resume = decideStatusWrite('HELD', 'ANSWERED');
    expect(resume.apply).toBe(true);
  });

  it('does not let a failed outbound call be flipped to busy by a second failure', () => {
    // Both are terminal at rank 4; the first one wins.
    expect(decideStatusWrite('FAILED', 'BUSY').apply).toBe(false);
    expect(decideStatusWrite('BUSY', 'FAILED').apply).toBe(false);
  });
});

describe('decideStatusWrite — out-of-order event stream', () => {
  const empty = {
    status: 'INITIATED' as const,
    answeredAt: null,
    endedAt: null,
    sipResponseCode: null,
    hangupCause: null,
    statusRank: 1,
  };

  function fold(stream: Array<'INITIATED' | 'RINGING' | 'ANSWERED' | 'COMPLETED' | 'NO_ANSWER'>) {
    let state: CallStateSnapshot = { ...empty };
    let tick = 0;
    for (const status of stream) {
      tick += 1;
      state = reduceCallState(state, {
        status,
        at: new Date(Date.UTC(2026, 0, 1, 0, 0, tick)),
      }).state;
    }
    return state;
  }

  it('keeps the answer for every ordering that observed it', () => {
    const streams: Array<Array<'INITIATED' | 'RINGING' | 'ANSWERED' | 'COMPLETED' | 'NO_ANSWER'>> =
      [
        ['INITIATED', 'RINGING', 'ANSWERED', 'COMPLETED'],
        ['COMPLETED', 'ANSWERED', 'RINGING', 'INITIATED'],
        ['ANSWERED', 'INITIATED', 'COMPLETED', 'RINGING'],
        ['RINGING', 'ANSWERED', 'NO_ANSWER', 'COMPLETED'],
        ['ANSWERED', 'NO_ANSWER', 'RINGING', 'COMPLETED'],
        ['COMPLETED', 'ANSWERED', 'NO_ANSWER'],
      ];

    for (const stream of streams) {
      const state = fold(stream);
      // The answered fact survives even when ANSWERED arrived after COMPLETED
      // and could not move the status.
      expect(state.answeredAt).not.toBeNull();
      // And the answered call was never re-described as missed or busy.
      expect(['ANSWERED', 'COMPLETED']).toContain(state.status);
    }
  });

  it('records the answered fact even when the status write is refused', () => {
    const completed = {
      status: 'COMPLETED' as const,
      answeredAt: null,
      endedAt: new Date('2026-01-01T00:05:00Z'),
      sipResponseCode: null,
      hangupCause: null,
      statusRank: 4,
    };
    const reduction = reduceCallState(completed, {
      status: 'ANSWERED',
      at: new Date('2026-01-01T00:00:30Z'),
    });
    expect(reduction.statusApplied).toBe(false);
    expect(reduction.reason).toBe('already-terminal');
    expect(reduction.factRecorded).toBe(true);
    expect(reduction.state.answeredAt).toEqual(new Date('2026-01-01T00:00:30Z'));
    expect(reduction.state.status).toBe('COMPLETED');
  });

  it('leaves the genuinely ambiguous case to reconciliation, not to guesswork', () => {
    // If a terminal failure is observed before any answer, the state machine
    // cannot know a bridge event is coming. It applies the failure; the CDR
    // reconciliation service resolves the conflict from the authoritative CDR
    // and the recorded event timestamps. Pretending otherwise would hide a gap.
    const state = fold(['NO_ANSWER', 'ANSWERED']);
    expect(state.status).toBe('NO_ANSWER');
    // The answer fact is still retained, which is what alerts an operator.
    expect(state.answeredAt).not.toBeNull();
  });

  it('does not invent an instant for an event with no timestamp', () => {
    const reduction = reduceCallState(empty, { status: 'ANSWERED', at: null });
    expect(reduction.state.answeredAt).toBeNull();
    expect(reduction.state.status).toBe('ANSWERED');
  });

  it('keeps a failure explanation when a later event carries none', () => {
    const failed = {
      ...empty,
      status: 'FAILED' as const,
      sipResponseCode: 403,
      hangupCause: 'CALL_REJECTED',
      statusRank: 4,
    };
    const reduction = reduceCallState(failed, { status: 'FAILED', at: new Date() });
    expect(reduction.state.sipResponseCode).toBe(403);
    expect(reduction.state.hangupCause).toBe('CALL_REJECTED');
  });
});

describe('SIP response mapping', () => {
  it.each([
    [403, 'FAILED'],
    [404, 'FAILED'],
    [408, 'NO_ANSWER'],
    [480, 'NO_ANSWER'],
    [486, 'BUSY'],
    [488, 'FAILED'],
    [503, 'FAILED'],
    [603, 'BUSY'],
  ])('maps %i to %s', (code, status) => {
    expect(outcomeForSipResponse(code)?.status).toBe(status);
  });

  it('explains 488 as a codec problem, not a generic failure', () => {
    expect(outcomeForSipResponse(488)?.message).toMatch(/codec/i);
  });

  it('explains 486 as busy and 603 as declined, distinctly', () => {
    const busy = outcomeForSipResponse(486)?.message ?? '';
    const declined = outcomeForSipResponse(603)?.message ?? '';
    expect(busy).not.toEqual(declined);
    expect(busy).toMatch(/busy/i);
    expect(declined).toMatch(/declin/i);
  });

  it('returns null for an unknown code rather than inventing an outcome', () => {
    expect(outcomeForSipResponse(299)).toBeNull();
    expect(outcomeForSipResponse(null)).toBeNull();
  });

  it('explains 401 and 407 as device authentication problems', () => {
    expect(outcomeForSipResponse(401)?.message).toMatch(/authentication/i);
    expect(outcomeForSipResponse(407)?.message).toMatch(/authentication/i);
  });
});

describe('hangup cause mapping', () => {
  it.each([
    ['USER_BUSY', 'BUSY'],
    ['NO_ANSWER', 'NO_ANSWER'],
    ['CALL_REJECTED', 'BUSY'],
    ['ORIGINATOR_CANCEL', 'CANCELED'],
    ['NORMAL_CLEARING', 'COMPLETED'],
    ['MEDIA_TIMEOUT', 'COMPLETED'],
    ['GATEWAY_DOWN', 'FAILED'],
  ])('maps %s to %s', (cause, status) => {
    expect(outcomeForHangupCause(cause)?.status).toBe(status);
  });

  it('is case insensitive', () => {
    expect(outcomeForHangupCause('user_busy')?.status).toBe('BUSY');
  });

  it('explains MEDIA_TIMEOUT as a runaway-charge guard, not a user hangup', () => {
    expect(outcomeForHangupCause('MEDIA_TIMEOUT')?.message).toMatch(/runaway charge/i);
  });

  it('explains PICKED_OFF / LOSE_RACE as another device answering', () => {
    expect(outcomeForHangupCause('PICKED_OFF')?.message).toMatch(/another device/i);
    expect(outcomeForHangupCause('LOSE_RACE')?.message).toMatch(/another device/i);
  });
});

describe('resolveCallOutcome — answered calls are not explained by SIP codes', () => {
  it('prefers the answer over a later 486 on a sibling leg', () => {
    const outcome = resolveCallOutcome({
      status: 'COMPLETED',
      sipResponseCode: 486,
      hangupCause: 'USER_BUSY',
      answeredAt: new Date('2026-01-01T00:00:00Z'),
    });
    expect(outcome.status).toBe('COMPLETED');
    expect(outcome.message).toBe('Call ended.');
  });

  it('uses the SIP code when the call was never answered', () => {
    const outcome = resolveCallOutcome({
      status: 'FAILED',
      sipResponseCode: 403,
      answeredAt: null,
    });
    expect(outcome.code).toBe('sip_403');
  });

  it('falls back to the hangup cause when there is no SIP code', () => {
    const outcome = resolveCallOutcome({
      status: 'BUSY',
      hangupCause: 'USER_BUSY',
      answeredAt: null,
    });
    expect(outcome.code).toBe('user_busy');
  });

  it('admits when it does not know, instead of claiming a failure', () => {
    const outcome = resolveCallOutcome({ status: 'FAILED', answeredAt: null });
    expect(outcome.code).toBe('unknown');
    expect(outcome.message).toMatch(/without a confirmed outcome/i);
  });
});

describe('durations and billing', () => {
  it('measures duration only when both ends exist', () => {
    expect(durationBetween(null, new Date())).toBeNull();
    expect(
      durationBetween(new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:01:30Z')),
    ).toBe(90);
  });

  it('refuses a negative duration instead of emitting one', () => {
    expect(
      durationBetween(new Date('2026-01-01T00:01:30Z'), new Date('2026-01-01T00:00:00Z')),
    ).toBeNull();
  });

  it('measures an answered call from the answer, not from the invite', () => {
    // 10 s of ringing then a 30 s call: duration is 30, not 40.
    const started = new Date('2026-01-01T00:00:00Z');
    const answered = new Date('2026-01-01T00:00:10Z');
    const ended = new Date('2026-01-01T00:00:40Z');
    expect(durationBetween(started, ended)).toBe(40);
    expect(answeredDuration(answered, ended)).toBe(30);
  });

  it('rounds a billable duration up to the configured increment', () => {
    expect(billableSecondsFor(0)).toBe(0);
    expect(billableSecondsFor(1)).toBe(6);
    expect(billableSecondsFor(6)).toBe(6);
    expect(billableSecondsFor(7)).toBe(12);
    expect(billableSecondsFor(61)).toBe(66);
    expect(billableSecondsFor(null)).toBeNull();
    expect(billableSecondsFor(-1)).toBeNull();
  });

  it('honours a different increment without assuming the default is the carrier truth', () => {
    expect(billableSecondsFor(61, 60)).toBe(120);
    expect(billableSecondsFor(61, 1)).toBe(61);
    expect(billableSecondsFor(61, 0)).toBe(66);
  });
});
