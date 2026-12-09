import { describe, expect, it } from 'vitest';

import {
  historyFromCalls,
  summarizeOutboundCalls,
  toDialStatus,
  type DialHistoryCall,
} from './dial-history';

const NOW = Date.parse('2026-12-09T12:00:00Z');
const call = (over: Partial<DialHistoryCall>): DialHistoryCall => ({
  id: 'c',
  destinationE164: '+13125550100',
  createdAt: '2026-12-08T12:00:00Z',
  startedAt: '2026-12-08T12:00:00Z',
  answeredAt: null,
  durationSeconds: null,
  status: 'NO_ANSWER',
  ...over,
});

describe('summarizeOutboundCalls (the server rules, in the browser)', () => {
  it('counts answers, unsuccessful calls and the average duration inside the window', () => {
    const summary = summarizeOutboundCalls(
      [
        call({
          id: '1',
          answeredAt: '2026-12-08T12:00:05Z',
          durationSeconds: 60,
          status: 'COMPLETED',
        }),
        call({ id: '2', status: 'BUSY', durationSeconds: 0 }),
        call({ id: '3', status: 'NO_ANSWER' }),
        call({ id: 'old', createdAt: '2026-10-01T00:00:00Z', status: 'COMPLETED' }),
      ],
      30,
      NOW,
    );
    expect(summary).toMatchObject({
      totalCalls: 3,
      answeredCalls: 1,
      answerRatePercent: 33.3,
      averageDurationSeconds: 30,
      unsuccessfulCalls: 2,
    });
    expect(summary.statusCounts.BUSY).toBe(1);
    expect(summary.statusCounts.NO_ANSWER).toBe(1);
  });

  it('reports no rate rather than 0 % when nothing was dialled', () => {
    expect(summarizeOutboundCalls([], 30, NOW)).toMatchObject({
      totalCalls: 0,
      answerRatePercent: null,
      averageDurationSeconds: null,
    });
  });

  it('maps every carrier status onto the Twilio ones', () => {
    expect(toDialStatus('REJECTED')).toBe('FAILED');
    expect(toDialStatus('ANSWERED')).toBe('IN_PROGRESS');
    expect(toDialStatus('ON_HOLD')).toBe('IN_PROGRESS');
    expect(toDialStatus('EARLY_MEDIA')).toBe('RINGING');
    expect(toDialStatus('AUTHORIZED')).toBe('INITIATED');
  });
});

describe('historyFromCalls', () => {
  it('finds the last call to a number, and the last number dialled, newest first', async () => {
    const history = historyFromCalls(['x'], async () => [
      call({ id: 'new', destinationE164: '+13125550111', startedAt: '2026-12-09T10:00:00Z' }),
      call({ id: 'older', destinationE164: '+13125550100', startedAt: '2026-12-08T10:00:00Z' }),
    ]);
    expect(await history.lastDialed()).toEqual({
      callId: 'new',
      destinationNumber: '+13125550111',
      lastDialedAt: '2026-12-09T10:00:00Z',
    });
    expect((await history.lastDial('+13125550100'))?.callId).toBe('older');
    expect(await history.lastDial('+13125550199')).toBeNull();
  });

  it('says "Last 100 calls" when one page could not cover 30 days', async () => {
    const full = Array.from({ length: 100 }, (_, i) =>
      call({ id: String(i), createdAt: new Date().toISOString() }),
    );
    const history = historyFromCalls(['x'], async () => full);
    const analytics = await history.analytics();
    expect(history.windowLabel(analytics)).toBe('Last 100 calls');
  });
});
