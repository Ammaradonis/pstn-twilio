import { describe, expect, it } from 'vitest';

import { isInboundCallBlocked, isInboundTextBlocked } from './inbound-block';

describe('inbound blocks', () => {
  it('blocks incoming texts to 877 and 667', () => {
    expect(isInboundTextBlocked('+18776524532')).toBe(true);
    expect(isInboundTextBlocked('+16672206726')).toBe(true);
    expect(isInboundTextBlocked('+15551234567')).toBe(false);
    expect(isInboundTextBlocked(undefined)).toBe(false);
  });

  it('blocks incoming calls to 877 only: 667 still rings the app and the AI agent', () => {
    expect(isInboundCallBlocked('+18776524532')).toBe(true);
    expect(isInboundCallBlocked('+16672206726')).toBe(false);
    expect(isInboundCallBlocked(null)).toBe(false);
  });
});
