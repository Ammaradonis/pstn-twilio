import { beforeEach, describe, expect, it } from 'vitest';

import { applyDesktopSiteViewport, iosModelFromDesktopUa } from './desktop-site';

// What each device really sends. The iPhone ones were read off an iPhone 18 Pro
// (iOS 27.2.1) through Safari's Web Inspector on 2026-12-07.
const IPHONE_SAFARI_DESKTOP =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Safari/605.1.15';
const IPHONE_SAFARI =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Mobile/15E148 Safari/604.1';
const MAC_SAFARI = IPHONE_SAFARI_DESKTOP;
const GALAXY_A36_DESKTOP =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36';

const IPHONE_18_PRO_SCREEN = { width: 402, height: 874 };
const IPAD_SCREEN = { width: 820, height: 1180 };
const MAC_SCREEN = { width: 1512, height: 982 };

// The tag index.html ships.
const PHONE_VIEWPORT =
  'width=device-width, initial-scale=1.0, viewport-fit=cover, interactive-widget=resizes-content';

function viewport(): string | null {
  return document.querySelector('meta[name="viewport"]')?.getAttribute('content') ?? null;
}

beforeEach(() => {
  document.head.innerHTML = `<meta name="viewport" content="${PHONE_VIEWPORT}">`;
});

describe('Request Desktop Website on an iPhone', () => {
  it('lays the page out at 980 px, like desktop mode on Android', () => {
    const changed = applyDesktopSiteViewport(
      document,
      { userAgent: IPHONE_SAFARI_DESKTOP, maxTouchPoints: 5 },
      IPHONE_18_PRO_SCREEN,
    );

    expect(changed).toBe(true);
    expect(viewport()).toBe('width=980, viewport-fit=cover');
  });

  it('adds the viewport tag when the page has none', () => {
    document.head.innerHTML = '';

    applyDesktopSiteViewport(
      document,
      { userAgent: IPHONE_SAFARI_DESKTOP, maxTouchPoints: 5 },
      IPHONE_18_PRO_SCREEN,
    );

    expect(viewport()).toBe('width=980, viewport-fit=cover');
  });

  it('works in landscape too (the short side decides)', () => {
    applyDesktopSiteViewport(
      document,
      { userAgent: IPHONE_SAFARI_DESKTOP, maxTouchPoints: 5 },
      { width: 874, height: 402 },
    );

    expect(viewport()).toBe('width=980, viewport-fit=cover');
  });
});

describe('everything else keeps the phone viewport', () => {
  it.each([
    ['the iPhone mobile website', IPHONE_SAFARI, 5, IPHONE_18_PRO_SCREEN],
    [
      'an iPad (desktop website by default, already desktop-sized)',
      IPHONE_SAFARI_DESKTOP,
      5,
      IPAD_SCREEN,
    ],
    ['a Mac (no touch points)', MAC_SAFARI, 0, MAC_SCREEN],
    [
      'Android "Desktop site" (Chrome already lays out at 980 px)',
      GALAXY_A36_DESKTOP,
      5,
      { width: 412, height: 915 },
    ],
  ])('%s', (_label, userAgent, maxTouchPoints, screen) => {
    const changed = applyDesktopSiteViewport(document, { userAgent, maxTouchPoints }, screen);

    expect(changed).toBe(false);
    expect(viewport()).toBe(PHONE_VIEWPORT);
  });
});

describe('iosModelFromDesktopUa', () => {
  it('tells an iPhone from an iPad by the screen', () => {
    const nav = { userAgent: IPHONE_SAFARI_DESKTOP, maxTouchPoints: 5 };
    expect(iosModelFromDesktopUa(nav, IPHONE_18_PRO_SCREEN)).toBe('iPhone');
    expect(iosModelFromDesktopUa(nav, IPAD_SCREEN)).toBe('iPad');
  });

  it('returns null for a real Mac and for a mobile user agent', () => {
    expect(
      iosModelFromDesktopUa({ userAgent: MAC_SAFARI, maxTouchPoints: 0 }, MAC_SCREEN),
    ).toBeNull();
    expect(
      iosModelFromDesktopUa({ userAgent: IPHONE_SAFARI, maxTouchPoints: 5 }, IPHONE_18_PRO_SCREEN),
    ).toBeNull();
  });
});
