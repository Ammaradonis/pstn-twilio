// This browser or installed app as one of the user's devices, plus the
// settings that belong to the device rather than the account (ringtone,
// vibration).

import { useSyncExternalStore } from 'react';

import type { RingtoneId } from './ringtone';

const DEVICE_ID_KEY = 'voice.deviceId';
const PREFS_KEY = 'voice.devicePrefs';

function safeGet(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeSet(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    /* private mode: keep for this session only */
  }
}

let sessionDeviceId: string | null = null;

export function deviceId(): string {
  const stored = safeGet(DEVICE_ID_KEY);
  if (stored) return stored;
  sessionDeviceId ??=
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `dev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  safeSet(DEVICE_ID_KEY, sessionDeviceId);
  return sessionDeviceId;
}

type NavigatorWithUaData = Navigator & {
  userAgentData?: { platform?: string; mobile?: boolean };
  standalone?: boolean;
};

type IosModel = 'iPhone' | 'iPad';

// The shortest side of an iPhone is 320–440 CSS pixels; the iPad mini starts at
// 744. Only needed when Safari's desktop-website mode hides the model.
const IPHONE_MAX_SHORT_SIDE = 500;

function screenShortSide(): number {
  try {
    const screen = typeof window === 'undefined' ? undefined : window.screen;
    const width = screen?.width ?? 0;
    const height = screen?.height ?? 0;
    if (!width || !height) return 0;
    return Math.min(width, height);
  } catch {
    return 0;
  }
}

/**
 * Safari's "Request Desktop Website" replaces the iPhone/iPad user agent with a
 * Mac's. An iOS device still reports up to five touch points where a Mac
 * reports none, so touch support is what gives it away; the screen size then
 * separates an iPhone from an iPad.
 */
function iosModelFromDesktopUa(nav: NavigatorWithUaData): IosModel | null {
  if (!/Macintosh|Mac OS X/.test(nav.userAgent)) return null;
  const touch = (nav.maxTouchPoints ?? 0) > 1 || nav.userAgentData?.mobile === true;
  if (!touch) return null;
  const shortSide = screenShortSide();
  if (shortSide > 0 && shortSide <= IPHONE_MAX_SHORT_SIDE) return 'iPhone';
  return 'iPad';
}

/** True when an iPhone or iPad is showing the desktop website (UA says Macintosh). */
export function isDesktopSiteMode(): boolean {
  const nav = navigator as NavigatorWithUaData;
  if (/iPhone|iPad|iPod|Android/.test(nav.userAgent)) return false;
  return iosModelFromDesktopUa(nav) !== null;
}

/** "Android", "iPhone", "Windows"… Android in "desktop site" mode still says Android. */
export function devicePlatform(): string {
  const nav = navigator as NavigatorWithUaData;
  const ua = nav.userAgent;
  const hinted = nav.userAgentData?.platform;
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua)) return 'iPad';
  // Without this an iPhone asking for the desktop website is reported as an
  // iPad (or a Mac), which renames the device and hides every iOS behaviour.
  const ios = iosModelFromDesktopUa(nav);
  if (ios) return ios;
  if (/Android/.test(ua) || hinted === 'Android') return 'Android';
  if (/Linux/.test(ua) && nav.maxTouchPoints > 0) return 'Android';
  if (/CrOS/.test(ua)) return 'Chromebook';
  if (/Windows/.test(ua)) return 'Windows';
  if (/Macintosh/.test(ua)) return 'Mac';
  if (/Linux/.test(ua)) return 'Linux';
  return hinted || 'Web';
}

function browserName(): string {
  const ua = navigator.userAgent;
  if (/SamsungBrowser/.test(ua)) return 'Samsung Internet';
  // EdgiOS / EdgA are Edge on iOS / Android; Edg is the desktop token.
  if (/Edg\/|EdgiOS|EdgA\//.test(ua)) return 'Edge';
  if (/OPR\/|OPT\//.test(ua)) return 'Opera';
  if (/FxiOS|Firefox\//.test(ua)) return 'Firefox';
  if (/CriOS|Chrome\//.test(ua)) return 'Chrome';
  if (/Safari\//.test(ua)) return 'Safari';
  return 'Browser';
}

export function isStandaloneApp(): boolean {
  const nav = navigator as NavigatorWithUaData;
  return (
    nav.standalone === true ||
    (typeof window.matchMedia === 'function' &&
      window.matchMedia('(display-mode: standalone)').matches)
  );
}

export function isIphone(): boolean {
  return devicePlatform() === 'iPhone';
}

export function isChromeOnIos(): boolean {
  return isIos() && browserName() === 'Chrome';
}

export function isSafariOnIos(): boolean {
  return isIos() && browserName() === 'Safari';
}

export function isGalaxyA36(): boolean {
  return (
    devicePlatform() === 'Android' &&
    (/SM-A366|Galaxy.*A36/i.test(navigator.userAgent) || /SM-A\d{3}/i.test(navigator.userAgent))
  );
}

/**
 * A Dynamic Island (iPhone 15 and later) or iOS 18+ means a modern handset.
 * Safari's desktop-website mode zeroes the safe-area insets and drops the OS
 * token from the UA, so asking for the desktop website counts as modern too.
 */
function isModernIphone(): boolean {
  return hasDynamicIsland() || iosVersion() >= 18 || isDesktopSiteMode();
}

/** A readable default name, e.g. "Galaxy A36 5G · Chrome" or "iPhone 18 Pro · Safari". */
export function defaultDeviceName(): string {
  const browser = browserName();
  if (isGalaxyA36()) {
    return isStandaloneApp() ? 'Galaxy A36 5G app' : `Galaxy A36 5G · ${browser}`;
  }
  if (isIphone()) {
    const model = isModernIphone() ? 'iPhone 18 Pro' : 'iPhone';
    return isStandaloneApp() ? `${model} app` : `${model} · ${browser}`;
  }
  const platform = devicePlatform();
  return isStandaloneApp() ? `${platform} app` : `${platform} · ${browser}`;
}

export function isIos(): boolean {
  const platform = devicePlatform();
  return platform === 'iPhone' || platform === 'iPad';
}

/**
 * Returns the iOS major version number, or 0 if not on iOS.
 * Mobile UAs carry the token "OS 26_1" ("OS 18_2_0"); Safari's desktop-website
 * mode drops it and only moves its own "Version/26.1" token with the OS.
 */
export function iosVersion(): number {
  if (!isIos()) return 0;
  const ua = navigator.userAgent;
  const os = /OS (\d+)[_.]/.exec(ua);
  if (os?.[1]) return parseInt(os[1], 10);
  const safari = /Version\/(\d+)/.exec(ua);
  if (safari?.[1]) return parseInt(safari[1], 10);
  return 0;
}

/**
 * True on iPhones that have a Dynamic Island (iPhone 14 Pro and later).
 * The Dynamic Island models all have a safe-area-inset-top of at least 59px
 * in standalone / fullscreen mode, whereas older notch phones top out at ~47px.
 * We use 55px as a conservative threshold so future models are included.
 * Falls back to false on non-iOS or when CSS env() is unavailable.
 */
export function hasDynamicIsland(): boolean {
  if (!isIos()) return false;
  try {
    const el = document.createElement('div');
    el.style.cssText =
      'position:fixed;top:env(safe-area-inset-top,0px);height:0;width:0;visibility:hidden';
    document.body.appendChild(el);
    const top = parseFloat(getComputedStyle(el).top) || 0;
    document.body.removeChild(el);
    return top >= 55;
  } catch {
    return false;
  }
}

export interface DevicePrefs {
  ringtone: RingtoneId;
  vibrate: boolean;
  // Show a system notification when a call rings while the app is in the background.
  callNotifications: boolean;
}

const DEFAULT_PREFS: DevicePrefs = { ringtone: 'voice', vibrate: true, callNotifications: true };
const listeners = new Set<() => void>();
let prefsCache: DevicePrefs | null = null;

export function getDevicePrefs(): DevicePrefs {
  if (prefsCache) return prefsCache;
  try {
    const raw = safeGet(PREFS_KEY);
    prefsCache = { ...DEFAULT_PREFS, ...(raw ? (JSON.parse(raw) as Partial<DevicePrefs>) : {}) };
  } catch {
    prefsCache = DEFAULT_PREFS;
  }
  return prefsCache;
}

export function setDevicePrefs(patch: Partial<DevicePrefs>): void {
  prefsCache = { ...getDevicePrefs(), ...patch };
  safeSet(PREFS_KEY, JSON.stringify(prefsCache));
  for (const listener of listeners) listener();
}

export function useDevicePrefs(): DevicePrefs {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getDevicePrefs,
    getDevicePrefs,
  );
}
