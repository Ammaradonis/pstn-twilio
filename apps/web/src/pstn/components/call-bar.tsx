import type { PstnProvider } from '@pstn-twilio/shared';
import { useEffect, useState } from 'react';

import type { PstnCallSnapshot, PstnLinkState } from '../hooks/use-pstn-device';

import { PstnBadge, PstnButton, formatE164 } from './pstn-ui';

/**
 * The one persistent call surface.
 *
 * Mounted at the shell level, never inside a route, so changing tabs cannot hide the
 * controls for a call that is still up. An incoming call is shown as *incoming* and
 * only becomes "answered" on the SIP 2xx — the timer starts from `answeredAt`, so it
 * cannot count a call that was never answered.
 */

const LINK_TONE: Record<PstnLinkState, 'ok' | 'warn' | 'bad' | 'neutral'> = {
  idle: 'neutral',
  connecting: 'warn',
  registering: 'warn',
  registered: 'ok',
  reconnecting: 'warn',
  'auth-failed': 'bad',
  'network-unavailable': 'bad',
  'media-unavailable': 'bad',
  failed: 'bad',
};

export function PstnLinkStatus({ state, detail }: { state: PstnLinkState; detail: string | null }) {
  const label =
    state === 'registered'
      ? 'Registered'
      : state === 'registering'
        ? 'Registering…'
        : state === 'connecting'
          ? 'Connecting…'
          : state === 'reconnecting'
            ? 'Reconnecting…'
            : state === 'auth-failed'
              ? 'Credential refused'
              : state === 'network-unavailable'
                ? 'No network'
                : state === 'media-unavailable'
                  ? 'Microphone blocked'
                  : state === 'failed'
                    ? 'Not registered'
                    : 'Offline';
  return (
    <span className="inline-flex items-center gap-1.5 text-xs text-slate-700">
      <span
        aria-hidden="true"
        className={`h-2 w-2 rounded-full ${
          LINK_TONE[state] === 'ok'
            ? 'bg-emerald-500'
            : LINK_TONE[state] === 'warn'
              ? 'bg-amber-500'
              : LINK_TONE[state] === 'bad'
                ? 'bg-rose-500'
                : 'bg-slate-400'
        }`}
      />
      {label}
      {detail && state !== 'registered' ? <span className="text-slate-400">({detail})</span> : null}
    </span>
  );
}

export function PstnCallBar({
  provider,
  call,
  onAnswer,
  onDecline,
  onHangup,
  onToggleMute,
  onToggleHold,
  onDtmf,
}: {
  provider: PstnProvider;
  call: PstnCallSnapshot;
  onAnswer: () => void;
  onDecline: () => void;
  onHangup: () => void;
  onToggleMute: () => void;
  onToggleHold: () => void;
  onDtmf: (digits: string) => void;
}) {
  const [elapsed, setElapsed] = useState(0);
  const [keypad, setKeypad] = useState(false);

  useEffect(() => {
    if (!call.answeredAt || call.endedAt) {
      setElapsed(0);
      return undefined;
    }
    const tick = () => setElapsed(Math.floor((Date.now() - call.answeredAt!) / 1000));
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [call.answeredAt, call.endedAt]);

  if (call.state === 'none') return null;

  const ringing = call.state === 'ringing' && call.direction === 'INBOUND';
  const active = call.state === 'answered' || call.state === 'held';
  const status =
    call.state === 'preparing'
      ? 'Preparing…'
      : call.state === 'calling'
        ? 'Calling…'
        : call.state === 'ringing'
          ? call.direction === 'INBOUND'
            ? 'Incoming call'
            : 'Ringing…'
          : call.state === 'answered'
            ? `${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, '0')}`
            : call.state === 'held'
              ? `On hold · ${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, '0')}`
              : call.state === 'ending'
                ? 'Ending…'
                : (call.notice ?? 'Call ended');

  return (
    <div
      className={`rounded border p-3 ${
        ringing ? 'border-emerald-300 bg-emerald-50' : 'border-slate-200 bg-white'
      }`}
      role="region"
      aria-label="Current call"
    >
      <div className="flex flex-wrap items-center gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <PstnBadge tone={ringing ? 'ok' : active ? 'ok' : 'neutral'}>
              {provider === 'VOIPMS' ? 'VoIP.ms' : 'Telnyx'}
            </PstnBadge>
            <span className="font-mono text-sm font-semibold text-slate-900">
              {formatE164(call.remoteNumber)}
            </span>
          </div>
          <p className="mt-0.5 text-xs text-slate-600">{status}</p>
          {call.notice && call.state !== 'failed' && call.state !== 'ended' ? (
            <p className="text-xs text-rose-700">{call.notice}</p>
          ) : null}
        </div>

        <div className="ml-auto flex flex-wrap items-center gap-2">
          {ringing && (
            <>
              <PstnButton tone="success" onClick={onAnswer}>
                Answer
              </PstnButton>
              <PstnButton tone="danger" onClick={onDecline}>
                Decline
              </PstnButton>
            </>
          )}

          {(active || call.state === 'calling') && (
            <>
              <PstnButton onClick={onToggleMute} aria-pressed={call.isMuted}>
                {call.isMuted ? 'Unmute' : 'Mute'}
              </PstnButton>
              <PstnButton onClick={onToggleHold} disabled={!active} aria-pressed={call.isHeld}>
                {call.isHeld ? 'Resume' : 'Hold'}
              </PstnButton>
              <PstnButton onClick={() => setKeypad((open) => !open)} disabled={!active}>
                Keypad
              </PstnButton>
              <PstnButton tone="danger" onClick={onHangup}>
                Hang up
              </PstnButton>
            </>
          )}

          {(call.state === 'ended' || call.state === 'failed') && (
            <PstnButton onClick={onHangup}>Clear</PstnButton>
          )}
        </div>
      </div>

      {keypad && active && (
        <div className="mt-3 grid max-w-xs grid-cols-3 gap-1">
          {['1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '0', '#'].map((key) => (
            <button
              key={key}
              type="button"
              onClick={() => onDtmf(key)}
              className="rounded border border-slate-200 px-3 py-2 text-base hover:bg-slate-50"
            >
              {key}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
