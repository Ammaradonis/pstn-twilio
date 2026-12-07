import { beforeEach, describe, expect, it } from 'vitest';

import {
  applyDesktopSiteViewport,
  enableDesktopLayout,
  iosModelFromDesktopUa,
  isIphoneHomeScreenApp,
  safeAreaScale,
} from './desktop-site';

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
  document.documentElement.style.removeProperty('--safe-scale');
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

// A window whose screen and orientation the test controls.
function fakeWindow(screen: { width: number; height: number }, landscape = false) {
  const listeners = new Map<string, () => void>();
  const win = {
    screen,
    matchMedia: (query: string) => ({ matches: query === '(orientation: landscape)' && landscape }),
    addEventListener: (type: string, fn: () => void) => listeners.set(type, fn),
    removeEventListener: (type: string) => listeners.delete(type),
  };
  return {
    win: win as unknown as Window,
    rotate(next: boolean, nextScreen = screen) {
      landscape = next;
      win.screen = nextScreen;
      listeners.get('orientationchange')?.();
    },
    listeners,
  };
}

function safeScale(): string {
  return document.documentElement.style.getPropertyValue('--safe-scale');
}

describe('the Home Screen app on an iPhone', () => {
  it('is recognised by the standalone flag or the display mode', () => {
    const noMedia = () => ({ matches: false });
    const standaloneMedia = (q: string) => ({ matches: q === '(display-mode: standalone)' });

    expect(
      isIphoneHomeScreenApp(
        { userAgent: IPHONE_SAFARI, maxTouchPoints: 5, standalone: true },
        noMedia,
      ),
    ).toBe(true);
    expect(
      isIphoneHomeScreenApp({ userAgent: IPHONE_SAFARI, maxTouchPoints: 5 }, standaloneMedia),
    ).toBe(true);
  });

  it('is not a Safari tab, an iPad or Android', () => {
    const noMedia = () => ({ matches: false });
    const standaloneMedia = (q: string) => ({ matches: q === '(display-mode: standalone)' });
    const IPAD =
      'Mozilla/5.0 (iPad; CPU OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Mobile/15E148 Safari/604.1';

    expect(
      isIphoneHomeScreenApp(
        { userAgent: IPHONE_SAFARI, maxTouchPoints: 5, standalone: false },
        noMedia,
      ),
    ).toBe(false);
    expect(
      isIphoneHomeScreenApp(
        { userAgent: IPAD, maxTouchPoints: 5, standalone: true },
        standaloneMedia,
      ),
    ).toBe(false);
    expect(
      isIphoneHomeScreenApp({ userAgent: GALAXY_A36_DESKTOP, maxTouchPoints: 5 }, standaloneMedia),
    ).toBe(false);
  });

  it('gets the 980 px layout while the console is shown, and its own viewport back after', () => {
    const { win, listeners } = fakeWindow(IPHONE_18_PRO_SCREEN);

    const restore = enableDesktopLayout(document, win);
    expect(viewport()).toBe('width=980, viewport-fit=cover');
    expect(listeners.size).toBe(2);

    restore();
    expect(viewport()).toBe(PHONE_VIEWPORT);
    expect(safeScale()).toBe('');
    expect(listeners.size).toBe(0);
  });
});

describe('safe-area insets at the 980 px layout', () => {
  // Measured on the iPhone 18 Pro: the 980 px page is zoomed to 402/980 and the
  // status bar is still reported as 62px, so 62px of CSS covers only a third of it.
  it('scales screen points to layout pixels', () => {
    expect(safeAreaScale(IPHONE_18_PRO_SCREEN, false)).toBeCloseTo(980 / 402, 5);
    expect(62 * safeAreaScale(IPHONE_18_PRO_SCREEN, false) * (402 / 980)).toBeCloseTo(62, 5);
  });

  it('uses the long side in landscape and never shrinks an inset', () => {
    expect(safeAreaScale({ width: 402, height: 874 }, true)).toBeCloseTo(980 / 874, 5);
    expect(safeAreaScale(MAC_SCREEN, true)).toBe(1);
    expect(safeAreaScale({ width: 0, height: 0 }, false)).toBe(1);
  });

  it('keeps --safe-scale in step with the orientation', () => {
    const phone = fakeWindow(IPHONE_18_PRO_SCREEN);

    const restore = enableDesktopLayout(document, phone.win);
    expect(Number(safeScale())).toBeCloseTo(980 / 402, 5);

    phone.rotate(true);
    expect(Number(safeScale())).toBeCloseTo(980 / 874, 5);

    restore();
  });
});
