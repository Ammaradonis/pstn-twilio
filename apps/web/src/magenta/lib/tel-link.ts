/**
 * The eSIM line's transport: a `tel:` link.
 *
 * There is no WebRTC leg here. Tapping Call hands the number to whatever the device
 * registers for `tel:` — the iPhone's own Phone app, which places the call on the
 * Magenta eSIM and inside the flat rate; on a PC, Microsoft Phone Link; on a Mac,
 * "Calls from iPhone". The page never carries the audio, and it cannot hang the call
 * up: that is the whole point of the scheme, and the whole of its limitation.
 */

/** `+436641234567` → `tel:+436641234567`. Spaces and brackets are stripped. */
export function telUrl(e164: string): string {
  return `tel:${e164.replace(/[\s()\-./]/g, '')}`;
}

/** A complete +E.164 number, i.e. one a `tel:` link can carry. */
export function isDialableTelTarget(e164: string | null | undefined): e164 is string {
  return typeof e164 === 'string' && /^\+[1-9]\d{6,14}$/.test(e164);
}

/**
 * Opens the number in the phone app. A real anchor click, not `location.href`: iOS
 * shows the "Call +43 …?" confirmation for a link, and a link is what the user's
 * own tap on a plain `<a href="tel:…">` would do.
 *
 * Returns false when there was nothing dialable to open.
 */
export function launchTel(e164: string, doc: Document = document): boolean {
  if (!isDialableTelTarget(e164)) return false;
  const anchor = doc.createElement('a');
  anchor.href = telUrl(e164);
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  doc.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
  }
  return true;
}

/** Where a `tel:` link lands, so the page can say what to expect before it is tapped. */
export type CallHandoff = 'iphone' | 'ipad' | 'android' | 'mac' | 'windows' | 'other';

export function detectCallHandoff(userAgent: string | undefined): CallHandoff {
  const ua = userAgent ?? '';
  if (/iPhone/i.test(ua)) return 'iphone';
  if (/iPad/i.test(ua)) return 'ipad';
  if (/Android/i.test(ua)) return 'android';
  if (/Macintosh|Mac OS X/i.test(ua)) return 'mac';
  if (/Windows/i.test(ua)) return 'windows';
  return 'other';
}

/**
 * What the user should expect to happen when they tap Call on this device. This is the
 * only honest answer a web page can give: whether a `tel:` link is handled, and by
 * which app, is the operating system's decision, not the browser's.
 */
export function handoffHint(handoff: CallHandoff): string {
  switch (handoff) {
    case 'iphone':
      return 'iOS asks “Call …?” and then dials on your Magenta eSIM. Sound, mute and hang-up are in the Phone app.';
    case 'ipad':
      return 'Calls from iPad hand off to the paired iPhone. Sound and hang-up stay in the Phone app.';
    case 'android':
      return 'Android opens the dialer with the number filled in. Sound and hang-up are in the dialer.';
    case 'mac':
      return 'macOS places the call through your iPhone (“Calls from iPhone”). Sound is on the Mac, hang-up is in the call window.';
    case 'windows':
      return 'Windows opens the default app for tel: links — Microsoft Phone Link, if you made it the default. Otherwise nothing opens: use the iPhone.';
    default:
      return 'This device opens tel: links in whatever app handles phone calls. If nothing opens, use the iPhone.';
  }
}
