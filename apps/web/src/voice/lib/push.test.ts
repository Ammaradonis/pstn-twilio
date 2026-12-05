import { describe, expect, it } from 'vitest';

import { currentPushState, pushSupported } from './push';

const IPHONE_SAFARI =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1';
// Safari's "Request Desktop Website": the iPhone now looks like a Mac.
const IPHONE_SAFARI_DESKTOP =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15';
const MAC_SAFARI = IPHONE_SAFARI_DESKTOP;

function stubBrowser(input: {
  userAgent: string;
  maxTouchPoints?: number;
  screen?: { width: number; height: number };
}): void {
  Object.defineProperty(navigator, 'userAgent', {
    configurable: true,
    get: () => input.userAgent,
  });
  Object.defineProperty(navigator, 'maxTouchPoints', {
    configurable: true,
    get: () => input.maxTouchPoints ?? 0,
  });
  Object.defineProperty(window, 'screen', {
    configurable: true,
    value: input.screen ?? { width: 0, height: 0 },
  });
}

describe('notification state on an iPhone that asked for the desktop website', () => {
  it('asks for the app to be installed instead of saying notifications are impossible', () => {
    stubBrowser({
      userAgent: IPHONE_SAFARI_DESKTOP,
      maxTouchPoints: 5,
      screen: { width: 393, height: 852 },
    });

    // jsdom exposes no service worker, push manager or Notification: exactly the
    // situation in Safari before Voice is added to the Home Screen.
    expect(pushSupported()).toBe(false);
    expect(currentPushState()).toBe('needs-install');
  });

  it('gives the same answer in the normal mobile view', () => {
    stubBrowser({
      userAgent: IPHONE_SAFARI,
      maxTouchPoints: 5,
      screen: { width: 393, height: 852 },
    });

    expect(currentPushState()).toBe('needs-install');
  });

  it('still reports a desktop browser without Web Push as unsupported', () => {
    stubBrowser({ userAgent: MAC_SAFARI, maxTouchPoints: 0, screen: { width: 1512, height: 982 } });

    expect(currentPushState()).toBe('unsupported');
  });
});
