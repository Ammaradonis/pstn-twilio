/**
 * This browser's SignalWire device id: a random UUID, kept in localStorage under a
 * SignalWire-only key. It is an identifier, not a secret: the SIP secret is never
 * kept anywhere but the SIP stack's memory.
 */
const KEY = 'signalwire.device-id';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function signalwireDeviceId(): string {
  try {
    const existing = window.localStorage.getItem(KEY);
    if (existing && UUID.test(existing)) return existing;
  } catch {
    // storage unavailable: a fresh id per page load still works
  }
  return resetSignalwireDeviceId();
}

export function resetSignalwireDeviceId(): string {
  const id = crypto.randomUUID();
  try {
    window.localStorage.setItem(KEY, id);
  } catch {
    // ignore
  }
  return id;
}

export function signalwireDeviceName(): string {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /Chrome\//.test(ua)
      ? 'Chrome'
      : /Firefox\//.test(ua)
        ? 'Firefox'
        : /Safari\//.test(ua)
          ? 'Safari'
          : 'Browser';
  const os = /Android/.test(ua)
    ? 'Android'
    : /iPhone|iPad/.test(ua)
      ? 'iOS'
      : /Windows/.test(ua)
        ? 'Windows'
        : /Mac OS X/.test(ua)
          ? 'macOS'
          : /Linux/.test(ua)
            ? 'Linux'
            : '';
  return `${browser}${os ? ` on ${os}` : ''}`;
}
