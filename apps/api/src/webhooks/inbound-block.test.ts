import { describe, expect, it } from 'vitest';

import { isInboundTextBlocked } from './inbound-block';

describe('inbound text blocks', () => {
  it('blocks incoming texts to 877 and 667', () => {
    expect(isInboundTextBlocked('+18776524532')).toBe(true);
    expect(isInboundTextBlocked('+16672206726')).toBe(true);
    expect(isInboundTextBlocked('+15551234567')).toBe(false);
    expect(isInboundTextBlocked(undefined)).toBe(false);
    expect(isInboundTextBlocked(null)).toBe(false);
  });
});
