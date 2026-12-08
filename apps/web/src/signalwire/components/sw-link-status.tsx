import type { SwPhase } from '../hooks/use-sw-phone';
import type { SwLinkState } from '../lib/sw-sip';

/**
 * The registration indicator. Green means one thing only: the SignalWire call server
 * answered this browser's REGISTER with 200 OK. Everything else is amber, red or grey.
 */
export function swLinkLabel(phase: SwPhase, link: SwLinkState): { text: string; dot: string } {
  if (phase === 'unavailable') return { text: 'SignalWire API unreachable', dot: 'bg-rose-500' };
  if (phase === 'blocked') return { text: 'Not available yet', dot: 'bg-slate-300' };
  if (phase === 'loading' || phase === 'idle') return { text: 'Loading…', dot: 'bg-slate-300' };
  switch (link) {
    case 'registered':
      return { text: 'Registered', dot: 'bg-emerald-500' };
    case 'connecting':
      return { text: 'Connecting…', dot: 'bg-amber-500' };
    case 'connected':
      return { text: 'Connected, registering…', dot: 'bg-amber-500' };
    case 'registration-failed':
      return { text: 'Registration failed', dot: 'bg-rose-500' };
    case 'disconnected':
      return { text: 'Disconnected', dot: 'bg-rose-500' };
    case 'unregistered':
      return { text: 'Not registered', dot: 'bg-amber-500' };
    default:
      return { text: 'Not connected', dot: 'bg-slate-300' };
  }
}

export function SwLinkStatus({ phase, link }: { phase: SwPhase; link: SwLinkState }) {
  const label = swLinkLabel(phase, link);
  return (
    <span
      className="inline-flex items-center gap-2 rounded-full border border-slate-200 bg-white px-3 py-1 text-xs font-medium text-slate-700"
      aria-live="polite"
    >
      <span className={`h-2 w-2 rounded-full ${label.dot}`} aria-hidden />
      {label.text}
    </span>
  );
}
