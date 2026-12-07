import type { SoftphoneCallState } from '@pstn-twilio/shared';
import { useEffect, useState } from 'react';

/**
 * Call controls: the in-call surface plus the incoming-call prompt.
 *
 * The timer is driven by `answeredAt` and only renders while the state is answered or
 * held. It cannot show a running clock for a call that has not connected, which is the
 * distinction the requirements call out (`answered` is not a synonym for `active`).
 */

export interface CallControlsProps {
  state: SoftphoneCallState;
  direction: 'INBOUND' | 'OUTBOUND' | null;
  remoteNumber: string | null;
  answeredAt: number | null;
  isMuted: boolean;
  isHeld: boolean;
  notice: string | null;
  onAnswer: () => void;
  onDecline: () => void;
  onHangup: () => void;
  onToggleMute: () => void;
  onToggleHold: () => void;
  onDtmf: (digit: string) => void;
}

const KEYPAD = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '0', '#'] as const;

const RINGING_STATES: SoftphoneCallState[] = ['calling', 'ringing', 'preparing'];
const LIVE_STATES: SoftphoneCallState[] = ['answered', 'held', 'connecting', 'reconnecting'];

function useElapsed(answeredAt: number | null, running: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [running]);
  if (!answeredAt || !running) return 0;
  return Math.max(0, Math.floor((now - answeredAt) / 1000));
}

export function formatDuration(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (minutes >= 60) {
    const hours = Math.floor(minutes / 60);
    return `${hours}:${String(minutes % 60).padStart(2, '0')}:${String(rest).padStart(2, '0')}`;
  }
  return `${minutes}:${String(rest).padStart(2, '0')}`;
}

export function CallControls(props: CallControlsProps) {
  const isIncoming = props.direction === 'INBOUND' && props.state === 'ringing';
  const isRinging = RINGING_STATES.includes(props.state);
  const isLive = LIVE_STATES.includes(props.state);
  const showKeypad = props.state === 'answered' || props.state === 'held';
  const elapsed = useElapsed(
    props.answeredAt,
    props.state === 'answered' || props.state === 'held',
  );

  if (props.state === 'none') return null;

  return (
    <section
      aria-live="polite"
      className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm"
    >
      <header className="flex items-start justify-between gap-4">
        <div>
          <p className="text-xs font-medium uppercase tracking-wide text-slate-500">
            {isIncoming
              ? 'Incoming call'
              : props.direction === 'OUTBOUND'
                ? 'Outgoing call'
                : 'Call'}
          </p>
          <p className="mt-1 text-2xl font-semibold tabular-nums text-slate-900">
            {props.remoteNumber ?? 'Unknown number'}
          </p>
        </div>
        <div className="text-right">
          <p className="text-xs uppercase tracking-wide text-slate-500">Status</p>
          <p className="mt-1 text-sm font-medium text-slate-900">{labelFor(props.state)}</p>
          {(props.state === 'answered' || props.state === 'held') && (
            <p className="mt-0.5 font-mono text-sm text-slate-600" data-testid="call-timer">
              {formatDuration(elapsed)}
            </p>
          )}
        </div>
      </header>

      {props.notice && (
        <p className="mt-3 rounded-md bg-slate-50 px-3 py-2 text-sm text-slate-700">
          {props.notice}
        </p>
      )}

      <div className="mt-4 flex flex-wrap items-center gap-2">
        {isIncoming && (
          <>
            <button type="button" onClick={props.onAnswer} className={primaryButton}>
              Answer
            </button>
            <button type="button" onClick={props.onDecline} className={dangerButton}>
              Decline
            </button>
          </>
        )}

        {isRinging && props.direction === 'OUTBOUND' && (
          <button type="button" onClick={props.onHangup} className={dangerButton}>
            Cancel
          </button>
        )}

        {isLive && !isIncoming && (
          <>
            <button type="button" onClick={props.onHangup} className={dangerButton}>
              Hang up
            </button>
            <button type="button" onClick={props.onToggleMute} className={secondaryButton}>
              {props.isMuted ? 'Unmute' : 'Mute'}
            </button>
            <button type="button" onClick={props.onToggleHold} className={secondaryButton}>
              {props.isHeld ? 'Resume' : 'Hold'}
            </button>
          </>
        )}
      </div>

      {showKeypad && (
        <div className="mt-4">
          <p className="text-xs font-medium uppercase tracking-wide text-slate-500">Keypad</p>
          <div className="mt-2 grid w-48 grid-cols-3 gap-1.5">
            {KEYPAD.map((digit) => (
              <button
                key={digit}
                type="button"
                onClick={() => props.onDtmf(digit)}
                className="rounded-md border border-slate-200 py-2 font-mono text-sm text-slate-800 hover:bg-slate-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-slate-900"
                aria-label={`Send ${digit}`}
              >
                {digit}
              </button>
            ))}
          </div>
          <p className="mt-2 text-xs text-slate-500">
            Keys are sent as RFC 4733 telephone-events. If the remote system ignores them, the call
            detail page reports whether the tone left this device.
          </p>
        </div>
      )}
    </section>
  );
}

export function labelFor(state: SoftphoneCallState): string {
  switch (state) {
    case 'preparing':
      return 'Authorizing';
    case 'calling':
      return 'Calling';
    case 'ringing':
      return 'Ringing';
    case 'connecting':
      return 'Connecting audio';
    case 'answered':
      return 'In call';
    case 'held':
      return 'On hold';
    case 'reconnecting':
      return 'Reconnecting';
    case 'ending':
      return 'Ending';
    case 'completed':
      return 'Ended';
    case 'failed':
      return 'Failed';
    case 'busy':
      return 'Busy';
    case 'no-answer':
      return 'No answer';
    case 'canceled':
      return 'Cancelled';
    case 'declined':
      return 'Declined';
    default:
      return 'Idle';
  }
}

const primaryButton =
  'rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-emerald-600';
const dangerButton =
  'rounded-lg bg-rose-600 px-4 py-2 text-sm font-semibold text-white hover:bg-rose-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-rose-600';
const secondaryButton =
  'rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-semibold text-slate-800 hover:bg-slate-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-slate-900';
