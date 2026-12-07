// Safari's "Request Desktop Website" on an iPhone.
//
// Safari swaps the iPhone user agent for a Mac's, but unlike Chrome's "Desktop
// site" on Android it keeps honouring the page's `width=device-width` viewport.
// The page therefore kept its 402 px phone layout and the request looked like
// it did nothing (seen on an iPhone 18 Pro, iOS 27.2.1, 2026-12-07). Laying the
// page out at 980 px, the width Chrome on Android uses, gives the iPhone the
// same desktop layout that desktop mode gives the Android phone.

export type IosModel = 'iPhone' | 'iPad';

type NavigatorLike = Pick<Navigator, 'userAgent' | 'maxTouchPoints'> & {
  userAgentData?: { mobile?: boolean };
};

type ScreenLike = Pick<Screen, 'width' | 'height'>;

/** The layout width Chrome on Android uses for "Desktop site". */
export const DESKTOP_SITE_LAYOUT_WIDTH = 980;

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

/**
 * Gives an iPhone that asked for the desktop website a 980 px layout. Runs
 * before the first render. An iPad is left alone: Safari asks for the desktop
 * website there by default and its screen is already desktop-sized.
 *
 * @returns true when the viewport was changed.
 */
export function applyDesktopSiteViewport(
  doc: Document = document,
  nav: NavigatorLike = navigator,
  screen: ScreenLike | undefined = currentScreen(),
): boolean {
  if (iosModelFromDesktopUa(nav, screen) !== 'iPhone') return false;
  let meta = doc.querySelector<HTMLMetaElement>('meta[name="viewport"]');
  if (!meta) {
    meta = doc.createElement('meta');
    meta.name = 'viewport';
    doc.head.appendChild(meta);
  }
  // No initial-scale: Safari then zooms the 980 px page out to fit the screen,
  // and pinch-zoom keeps working.
  meta.setAttribute('content', `width=${DESKTOP_SITE_LAYOUT_WIDTH}, viewport-fit=cover`);
  return true;
}
