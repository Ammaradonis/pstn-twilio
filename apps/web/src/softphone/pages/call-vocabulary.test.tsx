import { describe, expect, it } from 'vitest';

import { formatDuration, labelFor } from '../components/call-controls';

import { mapToPortalState } from './calls';

describe('call state vocabulary', () => {
  it('does not treat "active" as a synonym for answered, and labels every state', () => {
    // Every state the runtime can produce must have a distinct human label, so a
    // user is never shown a raw enum.
    const states = [
      'none',
      'preparing',
      'calling',
      'ringing',
      'connecting',
      'answered',
      'held',
      'reconnecting',
      'ending',
      'completed',
      'failed',
      'busy',
      'no-answer',
      'canceled',
      'declined',
    ] as const;
    const labels = new Set(states.map((state) => labelFor(state)));
    expect(labels.size).toBe(states.length);
    expect(labelFor('answered')).toBe('In call');
    expect(labelFor('preparing')).not.toBe(labelFor('calling'));
  });

  it('maps persisted statuses onto the portal vocabulary', () => {
    expect(mapToPortalState('ANSWERED')).toBe('answered');
    expect(mapToPortalState('HELD')).toBe('held');
    expect(mapToPortalState('NO_ANSWER')).toBe('no-answer');
    expect(mapToPortalState('INITIATED')).toBe('preparing');
    expect(mapToPortalState('COMPLETED')).toBe('completed');
  });
});

describe('call timer formatting', () => {
  it('formats under an hour as m:ss', () => {
    expect(formatDuration(0)).toBe('0:00');
    expect(formatDuration(9)).toBe('0:09');
    expect(formatDuration(61)).toBe('1:01');
    expect(formatDuration(3599)).toBe('59:59');
  });

  it('formats an hour or more as h:mm:ss', () => {
    expect(formatDuration(3600)).toBe('1:00:00');
    expect(formatDuration(3661)).toBe('1:01:01');
  });
});
