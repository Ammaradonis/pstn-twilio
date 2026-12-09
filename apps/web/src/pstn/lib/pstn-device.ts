import type { PstnProvider } from '@pstn-twilio/shared';

/**
 * The browser's device identity for one carrier portal.
 *
 * Deliberately separate per provider: the SIP credential is per *device*, so a
 * VoIP.ms page and a Telnyx page in the same browser are two endpoints. Sharing one
 * id would make each portal rotate the other's credential on every visit, which is
 * exactly the kind of race that produced a defect in the SignalWire bring-up.
 */

const PREFIX = 'pstn.device.';

function randomId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `dev-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
}

export function pstnDeviceId(provider: PstnProvider): string {
  const key = `${PREFIX}${provider.toLowerCase()}`;
  try {
    const existing = window.localStorage.getItem(key);
    if (existing && /^[A-Za-z0-9-]{8,64}$/.test(existing)) return existing;
    const created = randomId();
    window.localStorage.setItem(key, created);
    return created;
  } catch {
    // Private mode with storage disabled: a per-session id still works, at the cost
    // of a new device row per visit. Better than refusing to register.
    return randomId();
  }
}

export function forgetPstnDevice(provider: PstnProvider): void {
  try {
    window.localStorage.removeItem(`${PREFIX}${provider.toLowerCase()}`);
  } catch {
    /* nothing to do */
  }
}
