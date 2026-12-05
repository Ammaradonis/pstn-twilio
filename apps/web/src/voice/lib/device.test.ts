import { afterEach, describe, expect, it } from 'vitest';

import {
  defaultDeviceName,
  devicePlatform,
  iosVersion,
  isDesktopSiteMode,
  isIos,
  isIphone,
  isSafariOnIos,
} from './device';

// Every UA below is what the device really sends. The desktop-website ones are
// an iPhone/iPad with Safari's "Request Desktop Website" turned on.
const IPHONE_SAFARI =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1';
const IPHONE_SAFARI_DESKTOP =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15';
const IPHONE_CHROME_DESKTOP =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Safari/537.36';
const IPAD_SAFARI = 'Mozilla/5.0 (iPad; CPU OS 18_4 like Mac OS X) AppleWebKit/605.1.15';
const IPAD_SAFARI_DESKTOP =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.4 Safari/605.1.15';
const MAC_SAFARI = IPHONE_SAFARI_DESKTOP;
const IPHONE_FIREFOX =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/142.0 Mobile/15E148 Safari/605.1.15';
const GALAXY_A36 =
  'Mozilla/5.0 (Linux; Android 14; SM-A366B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Mobile Safari/537.36';
const GALAXY_A36_DESKTOP =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36';

const IPHONE_SCREEN = { width: 393, height: 852 };
const IPAD_SCREEN = { width: 820, height: 1180 };
const MAC_SCREEN = { width: 1512, height: 982 };

function stubBrowser(input: {
  userAgent: string;
  maxTouchPoints: number;
  screen: { width: number; height: number };
  uaMobile?: boolean;
}): void {
  Object.defineProperty(navigator, 'userAgent', {
    configurable: true,
    get: () => input.userAgent,
  });
  Object.defineProperty(navigator, 'maxTouchPoints', {
    configurable: true,
    get: () => input.maxTouchPoints,
  });
  Object.defineProperty(window, 'screen', {
    configurable: true,
    value: input.screen,
  });
  if (input.uaMobile !== undefined) {
    Object.defineProperty(navigator, 'userAgentData', {
      configurable: true,
      get: () => ({ mobile: input.uaMobile }),
    });
  }
}

afterEach(() => {
  Reflect.deleteProperty(navigator, 'userAgentData');
});

describe('iOS detection on a phone that asked for the desktop website', () => {
  it('still recognises the iPhone instead of calling it an iPad', () => {
    stubBrowser({
      userAgent: IPHONE_SAFARI_DESKTOP,
      maxTouchPoints: 5,
      screen: IPHONE_SCREEN,
      uaMobile: false,
    });

    expect(devicePlatform()).toBe('iPhone');
    expect(isIphone()).toBe(true);
    expect(isIos()).toBe(true);
    expect(isDesktopSiteMode()).toBe(true);
  });

  it('reads the iOS version from Safari, whose UA drops the OS token', () => {
    stubBrowser({
      userAgent: IPHONE_SAFARI_DESKTOP,
      maxTouchPoints: 5,
      screen: IPHONE_SCREEN,
    });

    expect(iosVersion()).toBe(26);
  });

  it('names the device the same as in the normal mobile view', () => {
    stubBrowser({
      userAgent: IPHONE_SAFARI_DESKTOP,
      maxTouchPoints: 5,
      screen: IPHONE_SCREEN,
    });
    const desktopName = defaultDeviceName();

    stubBrowser({ userAgent: IPHONE_SAFARI, maxTouchPoints: 5, screen: IPHONE_SCREEN });

    expect(desktopName).toBe('iPhone 18 Pro · Safari');
    expect(desktopName).toBe(defaultDeviceName());
  });

  it('keeps the model in Chrome, which sends no Version/ token', () => {
    stubBrowser({
      userAgent: IPHONE_CHROME_DESKTOP,
      maxTouchPoints: 5,
      screen: IPHONE_SCREEN,
    });

    expect(devicePlatform()).toBe('iPhone');
    expect(defaultDeviceName()).toBe('iPhone 18 Pro · Chrome');
  });

  it('reports a real Mac as a Mac with no desktop-site mode', () => {
    stubBrowser({ userAgent: MAC_SAFARI, maxTouchPoints: 0, screen: MAC_SCREEN });

    expect(devicePlatform()).toBe('Mac');
    expect(isIos()).toBe(false);
    expect(isDesktopSiteMode()).toBe(false);
    expect(isSafariOnIos()).toBe(false);
    expect(defaultDeviceName()).toBe('Mac · Safari');
  });

  it('still calls an iPad in desktop mode an iPad', () => {
    stubBrowser({
      userAgent: IPAD_SAFARI_DESKTOP,
      maxTouchPoints: 5,
      screen: IPAD_SCREEN,
    });

    expect(devicePlatform()).toBe('iPad');
    expect(isIphone()).toBe(false);
    expect(isDesktopSiteMode()).toBe(true);
    expect(iosVersion()).toBe(18);
    expect(defaultDeviceName()).toBe('iPad · Safari');
  });
});

describe('iOS detection in the normal mobile view', () => {
  it('recognises an iPhone with Safari', () => {
    stubBrowser({ userAgent: IPHONE_SAFARI, maxTouchPoints: 5, screen: IPHONE_SCREEN });

    expect(devicePlatform()).toBe('iPhone');
    expect(isIos()).toBe(true);
    expect(isDesktopSiteMode()).toBe(false);
    expect(iosVersion()).toBe(26);
    expect(isSafariOnIos()).toBe(true);
    expect(defaultDeviceName()).toBe('iPhone 18 Pro · Safari');
  });

  it('names Firefox for iOS instead of calling it Safari', () => {
    stubBrowser({ userAgent: IPHONE_FIREFOX, maxTouchPoints: 5, screen: IPHONE_SCREEN });

    expect(isSafariOnIos()).toBe(false);
    expect(defaultDeviceName()).toBe('iPhone 18 Pro · Firefox');
  });

  it('recognises an iPad', () => {
    stubBrowser({ userAgent: IPAD_SAFARI, maxTouchPoints: 5, screen: IPAD_SCREEN });

    expect(devicePlatform()).toBe('iPad');
    expect(isIphone()).toBe(false);
    expect(iosVersion()).toBe(18);
  });
});

describe('Android detection is unchanged', () => {
  it('names the Galaxy A36, including in desktop-site mode', () => {
    stubBrowser({ userAgent: GALAXY_A36, maxTouchPoints: 5, screen: { width: 412, height: 915 } });
    expect(devicePlatform()).toBe('Android');
    expect(defaultDeviceName()).toBe('Galaxy A36 5G · Chrome');
  });

  it('keeps Android in desktop-site mode instead of reporting Linux', () => {
    stubBrowser({
      userAgent: GALAXY_A36_DESKTOP,
      maxTouchPoints: 5,
      screen: { width: 412, height: 915 },
    });
    expect(devicePlatform()).toBe('Android');
  });
});
