import type { CallStatusTag } from '@pstn-twilio/shared';
import { beforeEach, describe, expect, it } from 'vitest';

import {
  appendCall,
  clearCalls,
  closeCall,
  estimateStatus,
  findLatestCall,
  readCall,
  readCalls,
  removeCall,
  statusFromStatuses,
  toDialHistoryCalls,
  updateCall,
  type MagentaCall,
} from './call-log';

function call(over: Partial<MagentaCall> = {}): MagentaCall {
  return {
    id: 'c1',
    destinationE164: '+436641234567',
    callerE164: '+436764641354',
    dialedAt: '2026-12-09T10:00:00.000Z',
    endedAt: '2026-12-09T10:02:00.000Z',
    estimatedSeconds: 120,
    status: 'COMPLETED',
    statusSource: 'estimate',
    statuses: [],
    ...over,
  };
}

describe('estimateStatus', () => {
  it('reads a few seconds as no answer and a minute as a conversation', () => {
    expect(estimateStatus(0)).toBe('NO_ANSWER');
    expect(estimateStatus(7)).toBe('NO_ANSWER');
    expect(estimateStatus(8)).toBe('COMPLETED');
    expect(estimateStatus(600)).toBe('COMPLETED');
  });
});

describe('statusFromStatuses', () => {
  it('maps the post-call statuses onto the call statuses', () => {
    expect(statusFromStatuses(['Voicemail'])).toBe('NO_ANSWER');
    expect(statusFromStatuses(['Rang out'])).toBe('NO_ANSWER');
    expect(statusFromStatuses(['Line is busy'])).toBe('BUSY');
    expect(statusFromStatuses(['Out-of-service number'])).toBe('FAILED');
    expect(statusFromStatuses(['Not interested'])).toBe('COMPLETED');
    expect(statusFromStatuses(['Booked a demo'])).toBe('COMPLETED');
  });

  it('lets the first status that says something win', () => {
    expect(statusFromStatuses(['Line is busy', 'Booked a demo'])).toBe('BUSY');
    expect(statusFromStatuses(['Booked a demo', 'Line is busy'])).toBe('COMPLETED');
  });

  it('says nothing when the statuses say nothing', () => {
    expect(statusFromStatuses([])).toBeNull();
    expect(statusFromStatuses(['Not a real tag' as CallStatusTag])).toBeNull();
  });
});

describe('the call log', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('keeps calls newest first and reads them back', () => {
    appendCall(call({ id: 'older', dialedAt: '2026-12-08T09:00:00.000Z' }));
    appendCall(call({ id: 'newer', dialedAt: '2026-12-09T09:00:00.000Z' }));
    expect(readCalls().map((entry) => entry.id)).toEqual(['newer', 'older']);
  });

  it('updates one call in place', () => {
    appendCall(call());
    updateCall('c1', { estimatedSeconds: 42, status: 'BUSY', statusSource: 'statuses' });
    expect(readCall('c1')).toMatchObject({
      estimatedSeconds: 42,
      status: 'BUSY',
      statusSource: 'statuses',
    });
  });

  it('removes a call the user says never happened', () => {
    appendCall(call());
    removeCall('c1');
    expect(readCalls()).toEqual([]);
  });

  it('clears everything', () => {
    appendCall(call({ id: 'a' }));
    appendCall(call({ id: 'b' }));
    clearCalls();
    expect(readCalls()).toEqual([]);
  });

  it('survives a corrupted store', () => {
    window.localStorage.setItem('magenta.calls', '{not json');
    expect(readCalls()).toEqual([]);
    window.localStorage.setItem('magenta.calls', JSON.stringify([{ nothing: true }, call()]));
    expect(readCalls().map((entry) => entry.id)).toEqual(['c1']);
  });
});

describe('closeCall', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('estimates the length from the time away and reads it as no answer when short', () => {
    appendCall(
      call({
        id: 'open',
        dialedAt: '2026-12-09T10:00:00.000Z',
        endedAt: null,
        estimatedSeconds: 0,
        status: 'INITIATED',
      }),
    );
    const closed = closeCall('open', new Date('2026-12-09T10:00:04.000Z'));
    expect(closed).toMatchObject({ estimatedSeconds: 4, status: 'NO_ANSWER' });
    expect(closed?.endedAt).toBe('2026-12-09T10:00:04.000Z');
  });

  it('keeps a status the user already chose', () => {
    appendCall(
      call({
        id: 'chosen',
        endedAt: null,
        status: 'BUSY',
        statusSource: 'statuses',
        statuses: ['Line is busy'],
      }),
    );
    const closed = closeCall('chosen', new Date('2026-12-09T10:30:00.000Z'));
    expect(closed?.status).toBe('BUSY');
    expect(closed?.statusSource).toBe('statuses');
  });

  it('does not turn a tab left open for a week into a week-long call', () => {
    appendCall(
      call({
        id: 'stale',
        dialedAt: '2026-12-01T10:00:00.000Z',
        endedAt: null,
        status: 'INITIATED',
      }),
    );
    const closed = closeCall('stale', new Date('2026-12-09T10:00:00.000Z'));
    expect(closed?.estimatedSeconds).toBe(6 * 60 * 60);
  });

  it('returns null for a call that is not in the log', () => {
    expect(closeCall('missing')).toBeNull();
  });
});

describe('findLatestCall', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('finds the call to that number whose hangup is nearest the panel', () => {
    appendCall(
      call({
        id: 'yesterday',
        dialedAt: '2026-12-08T10:00:00.000Z',
        endedAt: '2026-12-08T10:02:00.000Z',
      }),
    );
    appendCall(call({ id: 'today', dialedAt: '2026-12-09T10:00:00.000Z' }));

    expect(findLatestCall('+436641234567', '2026-12-09T10:02:00.000Z')?.id).toBe('today');
    expect(findLatestCall('+436641234567', '2026-12-08T10:02:00.000Z')?.id).toBe('yesterday');
  });

  it('falls back to the newest match without a time, and null for another number', () => {
    appendCall(call({ id: 'a', dialedAt: '2026-12-08T10:00:00.000Z' }));
    appendCall(call({ id: 'b', dialedAt: '2026-12-09T10:00:00.000Z' }));
    expect(findLatestCall('+436641234567')?.id).toBe('b');
    expect(findLatestCall('+43153113')).toBeNull();
  });
});

describe('toDialHistoryCalls', () => {
  it('gives the shared Outbound performance card the shapes it counts', () => {
    const [answered] = toDialHistoryCalls([call()]);
    expect(answered).toMatchObject({
      destinationE164: '+436641234567',
      status: 'COMPLETED',
      durationSeconds: 120,
    });
    expect(answered?.answeredAt).toBe('2026-12-09T10:02:00.000Z');

    const [unanswered] = toDialHistoryCalls([
      call({ status: 'NO_ANSWER', endedAt: null, estimatedSeconds: 0 }),
    ]);
    expect(unanswered).toMatchObject({ status: 'NO_ANSWER', durationSeconds: null });
    expect(unanswered?.answeredAt).toBeNull();
  });
});
