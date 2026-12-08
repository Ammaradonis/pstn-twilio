import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { io, type Socket } from 'socket.io-client';

import { useAuthStore } from '../../lib/auth-store';
import { SIGNALWIRE_API_BASE } from '../lib/sw-api';

/**
 * The `/signalwire` Socket.IO namespace on the SignalWire API (never the Twilio API's
 * socket). Events are hints: each one only invalidates the matching query, so a missed
 * event costs a refresh, never a wrong screen.
 */
export type SwRealtimeState = 'off' | 'connecting' | 'connected' | 'refused' | 'disconnected';

export function useSwRealtime(enabled: boolean): SwRealtimeState {
  const token = useAuthStore((state) => state.token);
  const queryClient = useQueryClient();
  const [state, setState] = useState<SwRealtimeState>('off');

  useEffect(() => {
    if (!enabled || !token) {
      setState('off');
      return undefined;
    }
    let origin: string;
    try {
      origin = new URL(SIGNALWIRE_API_BASE, window.location.href).origin;
    } catch {
      setState('off');
      return undefined;
    }
    setState('connecting');
    const socket: Socket = io(`${origin}/signalwire`, {
      auth: { token },
      transports: ['websocket'],
      reconnectionDelayMax: 30_000,
    });
    socket.on('signalwire.ready', () => setState('connected'));
    socket.on('signalwire.auth.error', () => setState('refused'));
    socket.on('disconnect', () =>
      setState((current) => (current === 'refused' ? current : 'disconnected')),
    );
    socket.on('connect_error', () => setState('disconnected'));
    const invalidateCalls = () =>
      void queryClient.invalidateQueries({ queryKey: ['signalwire', 'calls'] });
    socket.on('signalwire.call.updated', invalidateCalls);
    socket.on(
      'signalwire.device.registered',
      () => void queryClient.invalidateQueries({ queryKey: ['signalwire', 'devices'] }),
    );
    socket.on(
      'signalwire.device.unregistered',
      () => void queryClient.invalidateQueries({ queryKey: ['signalwire', 'devices'] }),
    );
    return () => {
      socket.removeAllListeners();
      socket.close();
    };
  }, [enabled, token, queryClient]);

  return state;
}
