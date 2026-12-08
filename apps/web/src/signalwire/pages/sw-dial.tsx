import { checkSignalwireDestination } from '@pstn-twilio/shared';
import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';

import { formatSwNumber, SwButton, SwCard, SwPageHeader } from '../components/sw-ui';
import { isSwCallLive, swPhone, useSwPhone } from '../hooks/use-sw-phone';

const KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '0', '#'];

/**
 * Manual dialing only: one number, typed or picked, one click. There is no list, queue,
 * redial loop or automatic retry anywhere in this portal.
 */
export function SwDialPage() {
  const [params] = useSearchParams();
  const [number, setNumber] = useState(params.get('number') ?? '');
  const bootstrap = useSwPhone((state) => state.bootstrap);
  const phase = useSwPhone((state) => state.phase);
  const link = useSwPhone((state) => state.link);
  const call = useSwPhone((state) => state.call);
  const callerIds = useMemo(
    () => (bootstrap?.callerIds ?? []).filter((c) => c.active && c.gatewayConfigured),
    [bootstrap],
  );
  const [callerIdId, setCallerIdId] = useState<string>('');

  useEffect(() => {
    if (callerIdId || callerIds.length === 0) return;
    const preferred = bootstrap?.settings.defaultCallerIdId;
    setCallerIdId(callerIds.find((c) => c.id === preferred)?.id ?? callerIds[0]?.id ?? '');
  }, [callerIds, callerIdId, bootstrap]);

  const check = useMemo(
    () => (number.trim() ? checkSignalwireDestination(number) : null),
    [number],
  );
  const live = isSwCallLive(call.state);

  const reasons: string[] = [];
  if (phase !== 'ready') reasons.push('The SignalWire phone is not ready.');
  else if (link !== 'registered')
    reasons.push('This browser is not registered with the SignalWire call server.');
  if (!bootstrap?.readiness.canCallPstn)
    reasons.push('Outbound PSTN calling is not available on this account yet.');
  if (callerIds.length === 0) reasons.push('No SignalWire caller ID is assigned to you.');
  if (!check) reasons.push('Enter a number.');
  else if (!check.allowed) reasons.push(check.message);
  if (live) reasons.push('A call is already in progress.');
  const canCall = reasons.length === 0;

  return (
    <div className="grid gap-4 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
      <div className="space-y-4">
        <SwPageHeader title="Dial">
          Outbound calls through SignalWire. US and Canada numbers only.
        </SwPageHeader>
        <SwCard>
          <form
            className="space-y-3"
            onSubmit={(event) => {
              event.preventDefault();
              if (canCall) void swPhone.callNumber(number, callerIdId || undefined);
            }}
          >
            <label className="block text-xs font-medium text-slate-600" htmlFor="sw-number">
              Number
            </label>
            <input
              id="sw-number"
              inputMode="tel"
              autoComplete="off"
              value={number}
              onChange={(event) => setNumber(event.target.value.slice(0, 40))}
              placeholder="(312) 555-0123"
              className="w-full rounded-md border-slate-300 text-lg tracking-wide"
            />
            {check && (
              <p className={`text-xs ${check.allowed ? 'text-slate-600' : 'text-rose-700'}`}>
                {check.allowed ? `Will dial ${formatSwNumber(check.normalized)}` : check.message}
              </p>
            )}
            <div className="grid grid-cols-3 gap-2">
              {KEYS.map((key) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setNumber((value) => `${value}${key}`.slice(0, 40))}
                  className="rounded-md border border-slate-200 bg-white py-3 text-xl font-medium text-slate-800 hover:bg-slate-50"
                >
                  {key}
                </button>
              ))}
            </div>
            <label className="block text-xs font-medium text-slate-600" htmlFor="sw-caller-id">
              Caller ID
            </label>
            <select
              id="sw-caller-id"
              value={callerIdId}
              onChange={(event) => setCallerIdId(event.target.value)}
              disabled={callerIds.length === 0}
              className="w-full rounded-md border-slate-300 text-sm"
            >
              {callerIds.length === 0 && <option value="">No caller ID assigned</option>}
              {callerIds.map((callerId) => (
                <option key={callerId.id} value={callerId.id}>
                  {formatSwNumber(callerId.e164)}
                  {callerId.label ? ` — ${callerId.label}` : ''} (
                  {callerId.kind === 'VERIFIED' ? 'verified caller ID' : 'SignalWire number'})
                </option>
              ))}
            </select>
            <div className="flex gap-2">
              <SwButton type="submit" tone="primary" disabled={!canCall}>
                Call
              </SwButton>
              <SwButton onClick={() => setNumber((value) => value.slice(0, -1))} disabled={!number}>
                Delete
              </SwButton>
            </div>
            {!canCall && number.trim() && (
              <ul className="list-disc pl-5 text-xs text-slate-600">
                {reasons.map((reason) => (
                  <li key={reason}>{reason}</li>
                ))}
              </ul>
            )}
          </form>
        </SwCard>
      </div>
      <div className="space-y-4">
        <SwCard title="Before you call">
          <ul className="space-y-2 text-sm text-slate-700">
            <li>
              <strong>No emergency calls.</strong>{' '}
              {bootstrap?.policy.emergency ?? 'Emergency numbers are refused.'}
            </li>
            <li>
              {bootstrap?.policy.international ?? 'International and premium numbers are refused.'}
            </li>
            <li>
              The caller ID is the SignalWire number or verified caller ID you choose; it cannot be
              typed in.
            </li>
            <li>Calls are not recorded on this platform.</li>
            {bootstrap && (
              <li>
                Limits: {bootstrap.limits.maxConcurrentCalls} call at a time,{' '}
                {bootstrap.limits.dailyCallLimit} calls a day,{' '}
                {Math.round(bootstrap.limits.maxCallSeconds / 60)} minutes per call.
              </li>
            )}
          </ul>
        </SwCard>
        {bootstrap && bootstrap.readiness.blockers.length > 0 && (
          <SwCard title="What is missing">
            <ul className="list-disc space-y-1 pl-5 text-sm text-slate-700">
              {bootstrap.readiness.blockers.map((blocker) => (
                <li key={blocker}>{blocker}</li>
              ))}
            </ul>
          </SwCard>
        )}
      </div>
    </div>
  );
}
