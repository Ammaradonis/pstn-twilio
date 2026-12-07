// The desktop layout on an iPhone.
//
// 1. Safari's "Request Desktop Website" swaps the iPhone user agent for a
//    Mac's, but unlike Chrome's "Desktop site" on Android it keeps honouring
//    the page's `width=device-width` viewport. The page therefore kept its
//    402 px phone layout and the request looked like it did nothing (seen on an
//    iPhone 18 Pro, iOS 27.2.1, 2026-12-07).
// 2. A Home Screen app has no desktop option at all; the owner wants the
//    console's desktop layout there too.
//
// Both get a 980 px layout, the width Chrome on Android uses, which Safari
// zooms out to fit the screen.

import { useLayoutEffect } from 'react';

export type IosModel = 'iPhone' | 'iPad';

type NavigatorLike = Pick<Navigator, 'userAgent' | 'maxTouchPoints'> & {
  userAgentData?: { mobile?: boolean };
  standalone?: boolean;
};

type ScreenLike = Pick<Screen, 'width' | 'height'>;

/** The layout width Chrome on Android uses for "Desktop site". */
export const DESKTOP_SITE_LAYOUT_WIDTH = 980;

export const DESKTOP_VIEWPORT = `width=${DESKTOP_SITE_LAYOUT_WIDTH}, viewport-fit=cover`;

// The shortest side of an iPhone is 320–440 CSS pixels; the iPad mini starts at
// 744. Only needed when Safari's desktop-website mode hides the model.
const IPHONE_MAX_SHORT_SIDE = 500;

function screenShortSide(screen: ScreenLike | undefined): number {
  try {
    const width = screen?.width ?? 0;
    const height = screen?.height ?? 0;
    if (!width || !height) return 0;
    return Math.min(width, height);
  } catch {
    return 0;
  }
}

function currentScreen(): ScreenLike | undefined {
  return typeof window === 'undefined' ? undefined : window.screen;
}

/**
 * Which iOS device sent a Mac user agent, or null when it is not one. An
 * iPhone or iPad still reports up to five touch points where a Mac reports
 * none; the screen size then separates an iPhone from an iPad.
 */
export function iosModelFromDesktopUa(
  nav: NavigatorLike,
  screen: ScreenLike | undefined = currentScreen(),
): IosModel | null {
  // A mobile UA names the device ("iPhone; CPU iPhone OS 18_7 like Mac OS X"),
  // so it is the regular website, not the desktop one.
  if (/iPhone|iPad|iPod|Android/.test(nav.userAgent)) return null;
  if (!/Macintosh|Mac OS X/.test(nav.userAgent)) return null;
  const touch = (nav.maxTouchPoints ?? 0) > 1 || nav.userAgentData?.mobile === true;
  if (!touch) return null;
  const shortSide = screenShortSide(screen);
  if (shortSide > 0 && shortSide <= IPHONE_MAX_SHORT_SIDE) return 'iPhone';
  return 'iPad';
}

/** The console opened from its Home Screen icon on an iPhone. */
export function isIphoneHomeScreenApp(
  nav: NavigatorLike = navigator,
  matchMedia: ((query: string) => { matches: boolean }) | undefined = typeof window === 'undefined'
    ? undefined
    : window.matchMedia?.bind(window),
): boolean {
  if (!/iPhone|iPod/.test(nav.userAgent)) return false;
  return nav.standalone === true || matchMedia?.('(display-mode: standalone)').matches === true;
}

function viewportMeta(doc: Document): HTMLMetaElement {
  let meta = doc.querySelector<HTMLMetaElement>('meta[name="viewport"]');
  if (!meta) {
    meta = doc.createElement('meta');
    meta.name = 'viewport';
    doc.head.appendChild(meta);
  }
  return meta;
}

/**
 * How many layout pixels one screen point is worth at the 980 px layout.
 * Safari reports env(safe-area-inset-*) in screen points even when it has
 * zoomed the page out (62px under the status bar at a 0.41 zoom), so every
 * inset has to be multiplied by this or the header slides back under the
 * clock. CSS reads it as --safe-scale (globals.css).
 */
export function safeAreaScale(
  screen: ScreenLike | undefined,
  landscape: boolean,
  layoutWidth = DESKTOP_SITE_LAYOUT_WIDTH,
): number {
  const width = screen?.width ?? 0;
  const height = screen?.height ?? 0;
  if (!width || !height) return 1;
  const deviceWidth = landscape ? Math.max(width, height) : Math.min(width, height);
  return Math.max(1, layoutWidth / deviceWidth);
}

/**
 * Lays the page out at 980 px and keeps --safe-scale in step with the
 * orientation.
 *
 * @returns a function that puts the previous viewport back.
 */
export function enableDesktopLayout(doc: Document = document, win: Window = window): () => void {
  const meta = viewportMeta(doc);
  const previous = meta.getAttribute('content');
  // No initial-scale: Safari then zooms the 980 px page out to fit the screen,
  // and pinch-zoom keeps working.
  meta.setAttribute('content', DESKTOP_VIEWPORT);

  const root = doc.documentElement;
  const update = () => {
    const landscape = win.matchMedia?.('(orientation: landscape)').matches === true;
    const scale = String(safeAreaScale(win.screen, landscape));
    // Safari applies the new viewport a moment later, and on a full page load
    // it sometimes left the console's elements with the old --safe-scale
    // (seen on the iPhone 18 Pro: two reloads out of three kept 34px instead
    // of 83px at the bottom). Setting the same value again does nothing there;
    // taking it away and computing styles once makes Safari pass the real
    // value down again.
    root.style.removeProperty('--safe-scale');
    void win.getComputedStyle?.(root).getPropertyValue('--safe-scale');
    root.style.setProperty('--safe-scale', scale);
  };
  update();
  // Again once Safari has switched to the new viewport, which fires resize, and
  // on the next frame in case it already had.
  const frame = win.requestAnimationFrame?.(update);
  win.addEventListener('resize', update);
  win.addEventListener('orientationchange', update);

  return () => {
    if (frame !== undefined) win.cancelAnimationFrame?.(frame);
    win.removeEventListener('resize', update);
    win.removeEventListener('orientationchange', update);
    root.style.removeProperty('--safe-scale');
    if (previous !== null) meta.setAttribute('content', previous);
  };
}

/**
 * Gives an iPhone that asked for the desktop website a 980 px layout, for the
 * whole visit. Runs before the first render. An iPad is left alone: Safari asks
 * for the desktop website there by default and its screen is already
 * desktop-sized.
 *
 * @returns true when the layout was changed.
 */
export function applyDesktopSiteViewport(
  doc: Document = document,
  nav: NavigatorLike = navigator,
  screen: ScreenLike | undefined = currentScreen(),
): boolean {
  if (iosModelFromDesktopUa(nav, screen) !== 'iPhone') return false;
  enableDesktopLayout(doc, doc.defaultView ?? window);
  return true;
}

/**
 * The console's desktop layout in the iPhone Home Screen app, for as long as
 * the console is on screen. The login page, /voice and /softphone keep the
 * phone layout they were designed for.
 */
export function useHomeScreenDesktopLayout(): void {
  useLayoutEffect(() => {
    if (!isIphoneHomeScreenApp()) return undefined;
    return enableDesktopLayout();
  }, []);
}
