import type { SoftphoneLinkState } from '@pstn-twilio/shared';

/**
 * Link status. The label for each state is deliberately concrete: "Registering" and
 * "Not registered" are different facts and an operator debugging a call needs to know
 * which one they are looking at.
 */
const LINK_LABELS: Record<SoftphoneLinkState, { label: string; tone: string; help: string }> = {
  disabled: {
    label: 'Not configured',
    tone: 'bg-slate-100 text-slate-700 ring-slate-300',
    help: 'The softphone server configuration is incomplete on this environment.',
  },
  idle: {
    label: 'Idle',
    tone: 'bg-slate-100 text-slate-700 ring-slate-300',
    help: 'Nothing is connected yet.',
  },
  connecting: {
    label: 'Connecting',
    tone: 'bg-amber-50 text-amber-800 ring-amber-200',
    help: 'Opening the secure WebSocket to the call server.',
  },
  registering: {
    label: 'Registering',
    tone: 'bg-amber-50 text-amber-800 ring-amber-200',
    help: 'Authenticating this device with the call server.',
  },
  registered: {
    label: 'Registered',
    tone: 'bg-emerald-50 text-emerald-800 ring-emerald-200',
    help: 'This device can place and receive calls.',
  },
  reconnecting: {
    label: 'Reconnecting',
    tone: 'bg-amber-50 text-amber-800 ring-amber-200',
    help: 'The connection dropped and is being restored. Calls already connected are unaffected.',
  },
  'auth-failed': {
    label: 'Authentication failed',
    tone: 'bg-rose-50 text-rose-800 ring-rose-200',
    help: 'The call server rejected this device’s credential. Reconnect to get a fresh one.',
  },
  'network-unavailable': {
    label: 'Network unavailable',
    tone: 'bg-rose-50 text-rose-800 ring-rose-200',
    help: 'This browser is offline.',
  },
  'media-unavailable': {
    label: 'Microphone unavailable',
    tone: 'bg-rose-50 text-rose-800 ring-rose-200',
    help: 'Calls cannot be placed or answered until a microphone is available.',
  },
  'manual-reconnect-required': {
    label: 'Reconnect needed',
    tone: 'bg-rose-50 text-rose-800 ring-rose-200',
    help: 'Automatic recovery gave up. Press Reconnect to try again.',
  },
};

export function LinkStatusPill({ state }: { state: SoftphoneLinkState }) {
  const config = LINK_LABELS[state];
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium ring-1 ring-inset ${config.tone}`}
      title={config.help}
    >
      <span className="h-1.5 w-1.5 rounded-full bg-current" aria-hidden />
      {config.label}
    </span>
  );
}

export function linkHelp(state: SoftphoneLinkState): string {
  return LINK_LABELS[state].help;
}
