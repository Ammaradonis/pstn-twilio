import { useCallback, useEffect, useState } from 'react';

/**
 * Helpers for the SIP softphones (BulkVS, SignalWire, VoIP.ms, Telnyx) behind the shared
 * Dial workspace, which was written against Twilio's runtime. These turn a SIP call's
 * state into the same five connection states Twilio's runtime reports.
 */

export type DialConnectionState = 'idle' | 'pending' | 'ringing' | 'open' | 'closed';

/**
 * Generic SIP call progress, one of: none | setting-up | ringing | connected | ended.
 * An incoming call that is still ringing maps to idle: its shell offers Answer/Decline,
 * and the Dial page must not read it as "their phone is ringing".
 */
export function toDialConnectionState(
  progress: 'none' | 'setting-up' | 'ringing' | 'connected' | 'ended',
  direction: 'INBOUND' | 'OUTBOUND' | null,
): DialConnectionState {
  if (direction === 'INBOUND' && progress !== 'connected') return 'idle';
  switch (progress) {
    case 'setting-up':
      return 'pending';
    case 'ringing':
      return 'ringing';
    case 'connected':
      return 'open';
    case 'ended':
      return 'closed';
    default:
      return 'idle';
  }
}

export function isLiveConnection(state: DialConnectionState): boolean {
  return state === 'pending' || state === 'ringing' || state === 'open';
}

export function browserSupportsWebRtc(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.RTCPeerConnection === 'function' &&
    typeof navigator !== 'undefined' &&
    Boolean(navigator.mediaDevices?.getUserMedia)
  );
}

export type MicPermissionState = 'granted' | 'denied' | 'prompt' | 'unknown';

/**
 * The microphone permission, for softphones that do not track it themselves, and a way
 * to ask for it (the stream is stopped at once: only the permission is wanted).
 */
export function useMicPermission(): {
  state: MicPermissionState;
  request: () => Promise<boolean>;
} {
  const [state, setState] = useState<MicPermissionState>('unknown');

  useEffect(() => {
    let status: PermissionStatus | null = null;
    let cancelled = false;
    const update = () => {
      if (!cancelled && status) setState(status.state as MicPermissionState);
    };
    navigator.permissions
      ?.query({ name: 'microphone' as PermissionName })
      .then((result) => {
        status = result;
        update();
        result.addEventListener?.('change', update);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      status?.removeEventListener?.('change', update);
    };
  }, []);

  const request = useCallback(async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      for (const track of stream.getTracks()) track.stop();
      setState('granted');
      return true;
    } catch (err) {
      const denied =
        err instanceof DOMException &&
        (err.name === 'NotAllowedError' || err.name === 'SecurityError');
      setState(denied ? 'denied' : 'unknown');
      return false;
    }
  }, []);

  return { state, request };
}

/** The caller-ID line a SIP Dial page last used, remembered per carrier. */
export function usePersistedLine(storageKey: string): [string | null, (id: string) => void] {
  const [lineId, setLineId] = useState<string | null>(() => {
    try {
      return window.localStorage.getItem(storageKey);
    } catch {
      return null;
    }
  });
  const choose = useCallback(
    (id: string) => {
      setLineId(id);
      try {
        window.localStorage.setItem(storageKey, id);
      } catch {
        // Not remembered; the choice still applies on this page.
      }
    },
    [storageKey],
  );
  return [lineId, choose];
}
