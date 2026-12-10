import type { SignalwireCallerIdDto } from '@pstn-twilio/shared';
import { useMemo } from 'react';
import { create } from 'zustand';

import { useSwPhone } from '../hooks/use-sw-phone';

/**
 * The SignalWire caller ID the pages dial from. Like the Twilio console's active
 * number, it is picked in the header and every page follows it. Stored under the key
 * the Dial page always used, as a bare id, so an earlier choice is kept.
 */
export const SW_LINE_STORAGE_KEY = 'pstn-signalwire.line';

function readLine(): string | null {
  try {
    return window.localStorage.getItem(SW_LINE_STORAGE_KEY);
  } catch {
    return null;
  }
}

interface SwLineState {
  lineId: string | null;
  setLineId: (id: string) => void;
}

export const useSwLineStore = create<SwLineState>((set) => ({
  lineId: readLine(),
  setLineId: (id) => {
    set({ lineId: id });
    try {
      window.localStorage.setItem(SW_LINE_STORAGE_KEY, id);
    } catch {
      // Not remembered; the choice still applies until the page reloads.
    }
  },
}));

/** The caller IDs this user may dial from, and the one in use. */
export function useSwLine(): {
  callerIds: SignalwireCallerIdDto[];
  line: SignalwireCallerIdDto | undefined;
  setLineId: (id: string) => void;
} {
  const bootstrap = useSwPhone((state) => state.bootstrap);
  const lineId = useSwLineStore((state) => state.lineId);
  const setLineId = useSwLineStore((state) => state.setLineId);
  const callerIds = useMemo(
    () => (bootstrap?.callerIds ?? []).filter((c) => c.active && c.gatewayConfigured),
    [bootstrap],
  );
  const line =
    callerIds.find((c) => c.id === lineId) ??
    callerIds.find((c) => c.id === bootstrap?.settings.defaultCallerIdId) ??
    callerIds[0];
  return { callerIds, line, setLineId };
}
