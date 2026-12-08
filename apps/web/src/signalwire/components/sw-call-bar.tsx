import { useEffect, useState } from 'react';

import { isSwCallLive, swPhone, useSwPhone, type SwCallState } from '../hooks/use-sw-phone';

import { formatSwDuration, formatSwNumber, SwButton } from './sw-ui';

const STATE_TEXT: Record<SwCallState, string> = {
  none: '',
  preparing: 'Authorizing…',
  calling: 'Calling…',
  ringing: 'Ringing…',
  early_media: 'Connecting (carrier audio)…',
  active: 'Connected',
  held: 'On hold',
  ended: 'Call ended',
  failed: 'Call failed',
};

const KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '0', '#'];

/** The one active-call surface, mounted by the shell so it survives page changes. */
export function SwCallBar() {
  const call = useSwPhone((state) => state.call);
  const [now, setNow] = useState(Date.now());
  const [keypad, setKeypad] = useState(false);

  useEffect(() => {
    if (!call.answeredAt || !isSwCallLive(call.state)) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [call.answeredAt, call.state]);

  if (call.state === 'none') return null;
  const live = isSwCallLive(call.state);
  const connected = call.state === 'active' || call.state === 'held';
  const who =
    call.kind === 'echo'
      ? 'Echo test (call server only, no carrier)'
      : formatSwNumber(call.destination);
  const elapsed = call.answeredAt
    ? formatSwDuration(Math.max(0, Math.floor((now - call.answeredAt) / 1000)))
    : null;

  return (
    <div
      className={`rounded-xl border p-4 shadow-sm ${call.state === 'failed' ? 'border-rose-200 bg-rose-50' : 'border-slate-200 bg-white'}`}
      role="region"
      aria-label="Current SignalWire call"
    >
      <div className="flex flex-wrap items-center gap-3">
        <div className="min-w-0">
          <p className="truncate text-sm font-semibold text-slate-900">{who}</p>
          <p className="text-xs text-slate-600">
            {STATE_TEXT[call.state]}
            {connected && elapsed ? ` · ${elapsed}` : ''}
          </p>
        </div>
        <div className="ml-auto flex flex-wrap gap-2">
          {connected && (
            <>
              <SwButton onClick={swPhone.toggleMute}>{call.muted ? 'Unmute' : 'Mute'}</SwButton>
              <SwButton onClick={swPhone.toggleHold}>{call.held ? 'Resume' : 'Hold'}</SwButton>
              <SwButton onClick={() => setKeypad((open) => !open)}>Keypad</SwButton>
            </>
          )}
          {live ? (
            <SwButton tone="danger" onClick={swPhone.hangup}>
              Hang up
            </SwButton>
          ) : (
            <SwButton onClick={swPhone.dismiss}>Dismiss</SwButton>
          )}
        </div>
      </div>
      {call.notice && <p className="mt-2 text-sm text-slate-700">{call.notice}</p>}
      {!live && call.kind === 'pstn' && (
        <p className="mt-2 text-xs text-slate-500">
          {call.record?.outcome
            ? `Recorded by the call server: ${call.record.outcome.title}${call.record.billableSeconds ? `, ${formatSwDuration(call.record.billableSeconds)} answered` : ''}.`
            : 'Final status not yet confirmed by the call server’s record.'}
        </p>
      )}
      {keypad && connected && (
        <div className="mt-3 grid max-w-xs grid-cols-3 gap-2">
          {KEYS.map((key) => (
            <button
              key={key}
              type="button"
              onClick={() => swPhone.sendDtmf(key)}
              className="rounded-md border border-slate-200 py-2 text-lg font-medium text-slate-800 hover:bg-slate-50"
            >
              {key}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
