import { describe, expect, it } from 'vitest';

import { decideSignalwireTransition, signalwireStatusFromCdr } from './call-state';
import { categorizeSignalwireSip, describeSignalwireOutcome } from './sip-status';
import type { SignalwireCallStatus, SignalwireEventSource } from './types';

const at = (
  status: SignalwireCallStatus,
  statusSource: SignalwireEventSource = 'API',
  answeredAt: string | null = null,
) => ({
  status,
  statusSource,
  answeredAt,
});

describe('decideSignalwireTransition', () => {
  it('moves forward through the lifecycle', () => {
    expect(decideSignalwireTransition(at('AUTHORIZED'), 'RINGING', 'DEVICE')).toMatchObject({
      apply: true,
      status: 'RINGING',
    });
    expect(decideSignalwireTransition(at('RINGING'), 'EARLY_MEDIA', 'DEVICE')).toMatchObject({
      apply: true,
    });
  });

  it('never treats early media as an answer', () => {
    const decision = decideSignalwireTransition(at('RINGING'), 'EARLY_MEDIA', 'FREESWITCH');
    expect(decision).toMatchObject({ apply: true, setsAnsweredAt: false });
    const answer = decideSignalwireTransition(at('EARLY_MEDIA'), 'IN_PROGRESS', 'FREESWITCH');
    expect(answer).toMatchObject({ apply: true, setsAnsweredAt: true });
  });

  it('ignores stale events that would move backwards', () => {
    expect(decideSignalwireTransition(at('IN_PROGRESS', 'DEVICE', 'x'), 'RINGING', 'CDR')).toEqual({
      apply: false,
      reason: 'stale_or_backwards',
    });
  });

  it('allows hold and resume on an answered call, but not before answer', () => {
    expect(
      decideSignalwireTransition(at('IN_PROGRESS', 'DEVICE', 'x'), 'ON_HOLD', 'DEVICE'),
    ).toMatchObject({ apply: true });
    expect(
      decideSignalwireTransition(at('ON_HOLD', 'DEVICE', 'x'), 'IN_PROGRESS', 'DEVICE'),
    ).toMatchObject({
      apply: true,
      setsAnsweredAt: false,
    });
    expect(decideSignalwireTransition(at('RINGING'), 'ON_HOLD', 'DEVICE')).toMatchObject({
      apply: false,
    });
  });

  it('keeps terminal states final', () => {
    for (const live of ['RINGING', 'IN_PROGRESS', 'EARLY_MEDIA'] as const) {
      expect(decideSignalwireTransition(at('COMPLETED', 'CDR'), live, 'CDR')).toEqual({
        apply: false,
        reason: 'terminal_is_final',
      });
    }
  });

  it('lets an authoritative CDR correct a terminal status a browser reported', () => {
    expect(decideSignalwireTransition(at('FAILED', 'DEVICE'), 'BUSY', 'CDR')).toMatchObject({
      apply: true,
      status: 'BUSY',
      correction: true,
    });
    expect(decideSignalwireTransition(at('BUSY', 'CDR'), 'FAILED', 'DEVICE')).toMatchObject({
      apply: false,
    });
    expect(decideSignalwireTransition(at('BUSY', 'CDR'), 'FAILED', 'CDR')).toMatchObject({
      apply: false,
    });
  });

  it('never turns an answered call into a missed one', () => {
    for (const late of ['BUSY', 'NO_ANSWER', 'REJECTED', 'CANCELED'] as const) {
      const decision = decideSignalwireTransition(
        at('IN_PROGRESS', 'DEVICE', '2026-12-08T00:00:00Z'),
        late,
        'CDR',
      );
      expect(decision).toMatchObject({ apply: true, status: 'COMPLETED', setsEndedAt: true });
    }
    expect(decideSignalwireTransition(at('COMPLETED', 'DEVICE', 'x'), 'NO_ANSWER', 'CDR')).toEqual({
      apply: false,
      reason: 'duplicate_status',
    });
  });

  it('reports duplicates as no-ops', () => {
    expect(decideSignalwireTransition(at('RINGING'), 'RINGING', 'FREESWITCH')).toEqual({
      apply: false,
      reason: 'duplicate_status',
    });
  });
});

describe('signalwireStatusFromCdr', () => {
  it('treats billsec as proof of answer', () => {
    expect(
      signalwireStatusFromCdr({
        billsec: 12,
        hangupCause: 'USER_BUSY',
        sipCode: 486,
        answered: false,
      }),
    ).toBe('COMPLETED');
  });
  it.each([
    [{ hangupCause: 'USER_BUSY', sipCode: 486 }, 'BUSY'],
    [{ hangupCause: 'ORIGINATOR_CANCEL', sipCode: 487 }, 'CANCELED'],
    [{ hangupCause: 'NO_ANSWER', sipCode: null }, 'NO_ANSWER'],
    [{ hangupCause: 'NO_USER_RESPONSE', sipCode: 480 }, 'NO_ANSWER'],
    [{ hangupCause: 'CALL_REJECTED', sipCode: 603 }, 'REJECTED'],
    [{ hangupCause: 'NORMAL_TEMPORARY_FAILURE', sipCode: 503 }, 'FAILED'],
    [{ hangupCause: 'INCOMPATIBLE_DESTINATION', sipCode: 488 }, 'FAILED'],
  ] as const)('%j → %s', (input, expected) => {
    expect(signalwireStatusFromCdr({ billsec: 0, answered: false, ...input })).toBe(expected);
  });
});

describe('categorizeSignalwireSip', () => {
  it.each([
    [400, 'unknown'],
    [401, 'auth_failure'],
    [403, 'account_restriction'],
    [404, 'invalid_destination'],
    [408, 'network_failure'],
    [480, 'no_answer'],
    [486, 'busy'],
    [487, 'canceled'],
    [488, 'media_failure'],
    [500, 'carrier_unavailable'],
    [502, 'carrier_unavailable'],
    [503, 'carrier_unavailable'],
    [603, 'rejected'],
  ] as const)('SIP %i → %s', (sipCode, category) => {
    expect(categorizeSignalwireSip({ sipCode })).toBe(category);
  });

  it('separates our own refusal from a carrier 403', () => {
    expect(
      categorizeSignalwireSip({ sipCode: 403, reasonPhrase: 'SignalWire Call Not Authorized' }),
    ).toBe('policy_refused');
    expect(
      categorizeSignalwireSip({ sipCode: 403, reasonPhrase: 'SignalWire Destination Refused' }),
    ).toBe('policy_refused');
    expect(categorizeSignalwireSip({ sipCode: 403, reasonPhrase: 'Forbidden' })).toBe(
      'account_restriction',
    );
    expect(categorizeSignalwireSip({ sipCode: 403, reasonPhrase: 'Invalid Caller ID' })).toBe(
      'caller_id_rejected',
    );
  });

  it('falls back to the FreeSWITCH hangup cause', () => {
    expect(categorizeSignalwireSip({ hangupCause: 'MEDIA_TIMEOUT', answered: true })).toBe(
      'media_failure',
    );
    expect(categorizeSignalwireSip({ hangupCause: 'UNALLOCATED_NUMBER' })).toBe(
      'invalid_destination',
    );
    expect(categorizeSignalwireSip({ hangupCause: 'NORMAL_CLEARING', answered: true })).toBe(
      'completed',
    );
  });

  it('returns user-facing text without codes or infrastructure details', () => {
    const outcome = describeSignalwireOutcome({ sipCode: 503 });
    expect(outcome.title).toBe('Carrier could not take the call');
    expect(outcome.detail).not.toMatch(/\d{3}|freeswitch|gateway/i);
  });
});
