import { checkDestination, type SoftphoneNumberDto } from '@pstn-twilio/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useAuthStore } from '../../lib/auth-store';
import { formatPhone } from '../../lib/format';
import { AudioDevices } from '../components/audio-devices';
import { formatDuration } from '../components/call-controls';
import { ContactPicker } from '../components/contact-picker';
import { DialPad } from '../components/dial-pad';
import { DialingScopeNotice, EmergencyNotice } from '../components/emergency-notice';
import { RECENT_CALLS_KEY, RecentCalls } from '../components/recent-calls';
import { SoftphoneStatus } from '../components/softphone-status';
import { useSoftphoneDevice, type UseSoftphoneDevice } from '../hooks/use-softphone-device';
import { callBlockers, callStateLabel, isCallInProgress } from '../lib/dial-readiness';
import { softphoneApi } from '../lib/softphone-api';
import { describeSoftphoneError } from '../lib/softphone-errors';

const MAX_DESTINATION_LENGTH = 40;

const TERMINAL = ['completed', 'failed', 'busy', 'no-answer', 'canceled', 'declined'];

/**
 * The Dial page: a browser softphone on the FreeSWITCH + BulkVS line.
 *
 * What it will not do, by design:
 *   - dial anything by itself. Every call starts from the operator pressing Call
 *     (or Enter) with the number on screen; "Call back" and contacts only fill
 *     the field;
 *   - say "Connected" before the SIP session is established, or show a timer
 *     before the far end answered;
 *   - rewrite the number. The field keeps what was typed; the line under it shows
 *     exactly what will be dialled, and the server re-checks it with the same
 *     policy module before it authorizes the call.
 */
export function DialerPage() {
  const device = useSoftphoneDevice();
  const user = useAuthStore((auth) => auth.user);
  const queryClient = useQueryClient();
  const showTechnicalDetail = user?.role === 'OWNER' || user?.role === 'ADMIN';

  const [destination, setDestination] = useState('');
  const [selectedNumberId, setSelectedNumberId] = useState('');
  const [prefilled, setPrefilled] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const callButtonRef = useRef<HTMLButtonElement>(null);

  // The shell starts the device; this is a no-op when it already has, and covers
  // the page being rendered on its own.
  useEffect(() => {
    void device.init();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the runtime is idempotent
  }, []);

  const numbers = useMemo(
    () =>
      (device.bootstrap?.numbers ?? []).filter(
        (number) => number.active && number.outboundEnabled && number.capabilitiesVoice,
      ),
    [device.bootstrap],
  );
  const callerId: SoftphoneNumberDto | undefined =
    numbers.find((number) => number.id === selectedNumberId) ?? numbers[0];

  const verdict = useMemo(
    () => (destination.trim() ? checkDestination(destination) : null),
    [destination],
  );

  const callState = device.call.state;
  const inProgress = isCallInProgress(callState);
  const blockers = callBlockers(device, {
    hasCallerId: Boolean(callerId),
    destinationAllowed: Boolean(verdict?.allowed),
    destinationEntered: destination.trim().length > 0,
  });
  const canDial = blockers.length === 0;

  const dial = useCallback(() => {
    if (!canDial || !callerId) return;
    setPrefilled(null);
    void device.makeCall({ phoneNumberId: callerId.id, destination });
  }, [canDial, callerId, destination, device]);

  const append = useCallback((key: string) => {
    setPrefilled(null);
    setDestination((current) => `${current}${key}`.slice(0, MAX_DESTINATION_LENGTH));
  }, []);

  const backspace = useCallback(() => {
    setPrefilled(null);
    setDestination((current) => current.slice(0, -1));
  }, []);

  const pressKey = useCallback(
    (key: string) => {
      if (callState === 'answered') device.sendDtmf(key);
      else if (!inProgress) append(key);
    },
    [append, callState, device, inProgress],
  );

  /** From recent calls or contacts: fills the field, never dials. */
  const fillNumber = useCallback(
    (e164: string) => {
      if (inProgress) return;
      setDestination(e164);
      setPrefilled(e164);
      requestAnimationFrame(() => callButtonRef.current?.focus());
    },
    [inProgress],
  );

  // Keyboard: digits, * and # type (or send tones on a connected call),
  // Backspace deletes, Enter calls. Typing inside a form field is left alone.
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      const tag = target?.tagName;
      if (target?.isContentEditable || tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT')
        return;
      if (/^[0-9*#]$/.test(event.key)) {
        event.preventDefault();
        pressKey(event.key);
      } else if (event.key === '+' && !inProgress) {
        event.preventDefault();
        append('+');
      } else if (event.key === 'Backspace' && !inProgress) {
        event.preventDefault();
        backspace();
      } else if (event.key === 'Enter' && tag !== 'BUTTON' && tag !== 'A' && canDial) {
        event.preventDefault();
        dial();
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [append, backspace, canDial, dial, inProgress, pressKey]);

  // A finished call belongs in the history straight away.
  useEffect(() => {
    if (TERMINAL.includes(callState)) {
      void queryClient.invalidateQueries({ queryKey: RECENT_CALLS_KEY });
    }
  }, [callState, queryClient]);

  const isVoiceAccount = user?.experience === 'voice';
  const contacts = useQuery({
    queryKey: ['softphone', 'contacts'],
    queryFn: softphoneApi.contacts,
    enabled: isVoiceAccount,
    staleTime: 60_000,
  });
  const contactNames = useMemo(() => {
    const names = new Map<string, string>();
    for (const contact of contacts.data ?? []) {
      for (const phone of contact.phones) names.set(phone.e164, contact.name);
    }
    return names;
  }, [contacts.data]);

  const serviceReachable = !(
    device.problem &&
    !device.bootstrap &&
    ['not-deployed', 'forbidden', 'unauthorized'].includes(device.problem.kind)
  );

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h1 className="text-xl font-semibold text-slate-900">Dial</h1>
          <p className="mt-0.5 text-sm text-slate-600">
            Calls are placed from this browser over the FreeSWITCH + BulkVS line.
          </p>
        </div>
      </header>

      <SoftphoneStatus device={device} showTechnicalDetail={showTechnicalDetail} />

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,7fr)_minmax(0,5fr)]">
        <section
          aria-label="Dialer"
          className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm sm:p-5"
        >
          {callState !== 'none' && <CallPanel device={device} />}

          {!inProgress && (
            <div className={callState !== 'none' ? 'mt-4' : ''}>
              {numbers.length > 1 ? (
                <div className="mb-3">
                  <label htmlFor="caller-id" className="text-xs font-medium text-slate-600">
                    Call from
                  </label>
                  <select
                    id="caller-id"
                    value={callerId?.id ?? ''}
                    onChange={(event) => setSelectedNumberId(event.target.value)}
                    className="mt-1 w-full rounded-lg border-slate-300 py-1.5 pl-2 pr-8 text-sm shadow-sm focus:border-slate-900 focus:ring-slate-900"
                  >
                    {numbers.map((number) => (
                      <option key={number.id} value={number.id}>
                        {formatPhone(number.phoneNumberE164)}
                        {number.friendlyName ? ` — ${number.friendlyName}` : ''}
                      </option>
                    ))}
                  </select>
                </div>
              ) : callerId ? (
                <p className="mb-3 text-xs text-slate-600">
                  Calling from{' '}
                  <span className="font-mono text-slate-900">
                    {formatPhone(callerId.phoneNumberE164)}
                  </span>
                  {callerId.friendlyName ? ` · ${callerId.friendlyName}` : ''}
                </p>
              ) : null}

              <label htmlFor="destination" className="sr-only">
                Number to call
              </label>
              <div className="flex items-center gap-2 rounded-xl border border-slate-300 bg-white px-3 shadow-sm focus-within:border-slate-900 focus-within:ring-1 focus-within:ring-slate-900">
                <input
                  ref={inputRef}
                  id="destination"
                  value={destination}
                  onChange={(event) => {
                    setPrefilled(null);
                    setDestination(event.target.value.slice(0, MAX_DESTINATION_LENGTH));
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      dial();
                    }
                  }}
                  inputMode="tel"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="Enter a number"
                  aria-describedby="destination-hint"
                  aria-invalid={verdict ? !verdict.allowed : undefined}
                  className="min-w-0 flex-1 border-0 bg-transparent py-3 font-mono text-2xl tracking-wide text-slate-900 placeholder:font-sans placeholder:text-base placeholder:tracking-normal placeholder:text-slate-400 focus:ring-0"
                />
                {destination && (
                  <>
                    <button
                      type="button"
                      onClick={backspace}
                      aria-label="Delete last digit"
                      className="rounded-md p-2 text-slate-500 hover:bg-slate-100 hover:text-slate-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-slate-900"
                    >
                      <span aria-hidden className="text-lg leading-none">
                        ⌫
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setPrefilled(null);
                        setDestination('');
                        inputRef.current?.focus();
                      }}
                      className="rounded-md px-2 py-1 text-xs font-medium text-slate-500 hover:bg-slate-100 hover:text-slate-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-slate-900"
                    >
                      Clear
                    </button>
                  </>
                )}
              </div>
              <p
                id="destination-hint"
                data-testid="dial-verdict"
                aria-live="polite"
                className={`mt-1.5 min-h-[1.25rem] text-sm ${
                  !verdict
                    ? 'text-slate-500'
                    : verdict.allowed
                      ? 'text-emerald-700'
                      : 'text-rose-700'
                }`}
              >
                {!verdict
                  ? 'US and Canada numbers. Type, paste or use the keypad.'
                  : verdict.allowed && verdict.normalized
                    ? `Will dial ${formatPhone(verdict.normalized)} (US/Canada)`
                    : verdict.message}
              </p>
              {prefilled && (
                <p className="mt-2 rounded-lg bg-sky-50 px-3 py-2 text-sm text-sky-900">
                  Check the number, then press Call. Nothing is dialled until you do.
                </p>
              )}
            </div>
          )}

          <div className="mt-4">
            <DialPad
              mode={inProgress ? 'tones' : 'dial'}
              disabled={inProgress && callState !== 'answered'}
              onKey={pressKey}
            />
          </div>

          <div className="mt-4">
            {inProgress ? (
              <InCallActions device={device} />
            ) : (
              <button
                ref={callButtonRef}
                type="button"
                onClick={dial}
                disabled={!canDial}
                aria-describedby={canDial ? undefined : 'call-blockers'}
                className="flex h-12 w-full items-center justify-center gap-2 rounded-xl bg-emerald-600 text-base font-semibold text-white shadow-sm hover:bg-emerald-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-600 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:bg-slate-200 disabled:text-slate-500 disabled:shadow-none"
              >
                <span aria-hidden>✆</span> Call
              </button>
            )}
            {!inProgress && blockers.length > 0 && (
              <p
                id="call-blockers"
                className="mt-2 text-xs text-slate-500"
                data-testid="call-blockers"
              >
                {blockers[0]}
              </p>
            )}
          </div>

          <div className="mt-5 border-t border-slate-100 pt-4">
            <h2 className="text-xs font-semibold uppercase tracking-wide text-slate-500">
              Audio devices
            </h2>
            <div className="mt-2">
              <AudioDevices device={device} />
            </div>
          </div>
        </section>

        <div className="space-y-4">
          <RecentCalls
            onUseNumber={fillNumber}
            contactNames={contactNames}
            enabled={serviceReachable}
            busy={inProgress}
          />
          {isVoiceAccount && (
            <ContactPicker
              contacts={contacts.data ?? []}
              loading={contacts.isLoading}
              error={
                contacts.isError
                  ? describeSoftphoneError(contacts.error, 'load contacts').message
                  : null
              }
              disabled={inProgress}
              onUseNumber={fillNumber}
            />
          )}
        </div>
      </div>

      <div className="space-y-2">
        {/* Before bootstrap there is no server text; the heading alone says it. */}
        <EmergencyNotice compact text={device.bootstrap?.emergencyNotice ?? ''} />
        <DialingScopeNotice />
      </div>
    </div>
  );
}

/** The current call: who, what state, how long, and anything to explain. */
function CallPanel({ device }: { device: UseSoftphoneDevice }) {
  const { call } = device;
  const live = call.state === 'answered' || call.state === 'held';
  const incoming = call.direction === 'INBOUND';
  const finished = TERMINAL.includes(call.state);
  return (
    <div
      aria-live="polite"
      data-testid="call-panel"
      className={`rounded-xl px-4 py-4 ${
        finished ? 'bg-slate-100 text-slate-900' : 'bg-slate-900 text-white'
      }`}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p
            className={`text-xs font-medium uppercase tracking-wide ${finished ? 'text-slate-500' : 'text-slate-300'}`}
          >
            {incoming ? 'Incoming call' : 'Outgoing call'}
          </p>
          <p className="mt-1 truncate font-mono text-2xl font-semibold tabular-nums">
            {call.remoteNumber ? formatPhone(call.remoteNumber) : 'Unknown number'}
          </p>
        </div>
        <div className="shrink-0 text-right">
          <p className="text-sm font-semibold" data-testid="call-state">
            {callStateLabel(call.state)}
          </p>
          {live && <CallTimer answeredAt={call.answeredAt} />}
        </div>
      </div>
      {call.notice && (
        <p className={`mt-2 text-sm ${finished ? 'text-slate-700' : 'text-slate-200'}`}>
          {call.notice}
        </p>
      )}
      {call.remoteAudio === 'blocked' && (
        <button
          type="button"
          onClick={device.resumeAudio}
          className="mt-3 rounded-lg bg-white px-3 py-1.5 text-sm font-semibold text-slate-900 hover:bg-slate-100"
        >
          Tap to hear the call
        </button>
      )}
      {call.dtmfSent && (
        <p className="mt-2 font-mono text-xs text-slate-300">Tones sent: {call.dtmfSent}</p>
      )}
    </div>
  );
}

function CallTimer({ answeredAt }: { answeredAt: number | null }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, []);
  if (!answeredAt) return null;
  return (
    <p className="mt-0.5 font-mono text-sm tabular-nums text-slate-300" data-testid="call-timer">
      {formatDuration(Math.max(0, Math.floor((now - answeredAt) / 1000)))}
    </p>
  );
}

/** Buttons for the call in progress; each one maps to a real SIP operation. */
function InCallActions({ device }: { device: UseSoftphoneDevice }) {
  const { call } = device;
  const incomingRinging = call.direction === 'INBOUND' && call.state === 'ringing';
  const live = call.state === 'answered' || call.state === 'held';
  const media = live || call.state === 'connecting';
  const ending = call.state === 'ending';

  if (incomingRinging) {
    return (
      <div className="grid grid-cols-2 gap-2">
        <button
          type="button"
          onClick={device.answer}
          className={`${bigButton} bg-emerald-600 text-white hover:bg-emerald-500 focus-visible:ring-emerald-600`}
        >
          Answer
        </button>
        <button
          type="button"
          onClick={device.decline}
          className={`${bigButton} bg-rose-600 text-white hover:bg-rose-500 focus-visible:ring-rose-600`}
        >
          Decline
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-2">
      <div className="grid grid-cols-2 gap-2">
        <button
          type="button"
          onClick={device.toggleMute}
          disabled={!media}
          aria-pressed={call.isMuted}
          className={`${smallButton} ${call.isMuted ? 'border-amber-300 bg-amber-50 text-amber-900' : ''}`}
        >
          {call.isMuted ? 'Unmute' : 'Mute'}
        </button>
        <button
          type="button"
          onClick={device.toggleHold}
          disabled={!live}
          aria-pressed={call.isHeld}
          className={`${smallButton} ${call.isHeld ? 'border-amber-300 bg-amber-50 text-amber-900' : ''}`}
        >
          {call.isHeld ? 'Resume' : 'Hold'}
        </button>
      </div>
      <button
        type="button"
        onClick={device.hangup}
        disabled={ending}
        className={`${bigButton} w-full bg-rose-600 text-white hover:bg-rose-500 focus-visible:ring-rose-600 disabled:opacity-60`}
      >
        {ending ? 'Ending…' : live || call.state === 'connecting' ? 'Hang up' : 'Cancel call'}
      </button>
      {call.state === 'held' && (
        <p className="text-xs text-slate-500">The keypad is paused while the call is on hold.</p>
      )}
    </div>
  );
}

const bigButton =
  'flex h-12 items-center justify-center rounded-xl text-base font-semibold shadow-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2';
const smallButton =
  'h-11 rounded-xl border border-slate-300 bg-white text-sm font-semibold text-slate-800 hover:bg-slate-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-slate-900 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-40';
