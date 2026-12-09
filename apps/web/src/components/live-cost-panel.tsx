import type {
  CostChargeBundleDto,
  CostLiveDto,
  CostRateDto,
  CostSoftphone,
} from '@pstn-twilio/shared';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';

import { ApiError } from '../lib/api-client';
import { useAuthStore } from '../lib/auth-store';
import { billedMinutes, costsApi, formatClockMs, formatMoney } from '../lib/costs-api';

/** Where each softphone's Math House lives. */
export const MATH_HOUSE_PATH: Record<CostSoftphone, string> = {
  twilio: '/math-house',
  bulkvs: '/softphone/math-house',
  signalwire: '/signalwire/math-house',
  voipms: '/voipms/math-house',
  telnyx: '/telnyx/math-house',
  magenta: '/magenta/math-house',
};

const POLL_MS = 5_000;
const TICK_MS = 100;

/** "0:37", "12:05": a call's running time. */
function clock(seconds: number): string {
  const s = Math.floor(seconds);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** "1 min" / "6 s" / "per second": how a carrier rounds. */
function stepText(incrementSec: number): string {
  if (incrementSec >= 60) return 'per started minute';
  if (incrementSec > 1) return `in ${incrementSec}-second steps`;
  return 'per second';
}

interface Estimate {
  /** Cost of the time talked so far, at the rate, without rounding. */
  running: number;
  /** What the carrier would bill if the call ended now, with its rounding. */
  billedNow: number;
  math: string[];
}

/**
 * The ticking estimate. The phone leg is billed from the answer (`talkSeconds`);
 * a leg billed alongside it, like Twilio's browser leg, runs from the moment the
 * call was placed, ringing included (`legSeconds`).
 */
export function estimateCall(
  rate: CostRateDto,
  talkSeconds: number,
  legSeconds = talkSeconds,
): Estimate {
  const legs = [
    {
      label: 'call',
      perMinute: rate.perMinute,
      incrementSec: rate.incrementSec,
      seconds: talkSeconds,
    },
    ...rate.extras.map((e) => ({
      label: e.label,
      perMinute: e.perMinute,
      incrementSec: e.incrementSec,
      seconds: legSeconds,
    })),
  ];
  let running = 0;
  let billedNow = 0;
  const math: string[] = [];
  for (const leg of legs) {
    const minutes = billedMinutes(leg.seconds, leg.incrementSec);
    running += (leg.perMinute * leg.seconds) / 60;
    billedNow += leg.perMinute * minutes;
    math.push(
      `${leg.label}: ${Number(minutes.toFixed(4))} min × ${formatMoney(leg.perMinute, rate.currency)}/min = ${formatMoney(
        leg.perMinute * minutes,
        rate.currency,
      )}`,
    );
  }
  return { running, billedNow, math };
}

/**
 * The bottom of every Dial page: the carrier balance as last read (to the
 * millisecond, re-read every 5 s), the last thing the carrier charged with its
 * math, and during a call an estimate that ticks every 100 ms until the carrier
 * posts the real charge.
 */
export function LiveCostPanel({
  softphone,
  callActive,
  callOpen,
  destination,
  from,
}: {
  softphone: CostSoftphone;
  /** A call is being placed, rings or runs. */
  callActive: boolean;
  /** The call is answered: the phone leg is being billed. */
  callOpen: boolean;
  destination: string | null;
  from: string | null;
}) {
  const role = useAuthStore((state) => state.user?.role);
  const allowed = role === 'OWNER' || role === 'ADMIN';
  const [now, setNow] = useState(() => Date.now());
  const [call, setCall] = useState<CallTimes | null>(null);
  const [lastCall, setLastCall] = useState<CallTimes | null>(null);
  const callRef = useRef<CallTimes | null>(null);
  // The number being called, frozen while the call runs so the rate doesn't follow typing.
  const destinationRef = useRef(destination);
  const [callTo, setCallTo] = useState<string | null>(null);
  useEffect(() => {
    if (!callActive) destinationRef.current = destination;
  }, [callActive, destination]);
  const to = callActive ? (callTo ?? destination) : destination;

  const live = useQuery({
    queryKey: ['costs-live', softphone, to, from],
    queryFn: () => costsApi.live(softphone, to, from),
    enabled: allowed,
    refetchInterval: POLL_MS,
    refetchIntervalInBackground: false,
    placeholderData: (previous) => previous,
    retry: false,
  });

  useEffect(() => {
    if (!allowed) return;
    const timer = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(timer);
  }, [allowed]);

  useEffect(() => {
    const now = Date.now();
    const current = callRef.current;
    if (callActive && !current) {
      callRef.current = { start: now, answered: callOpen ? now : null, end: null };
      setCallTo(destinationRef.current);
      setLastCall(null);
    } else if (callActive && current && callOpen && current.answered === null) {
      callRef.current = { ...current, answered: now };
    } else if (!callActive && current) {
      setLastCall({ ...current, end: now });
      callRef.current = null;
    }
    setCall(callRef.current);
  }, [callActive, callOpen]);

  if (!allowed) return null;

  const data = live.data;
  const error = live.error;
  return (
    <section className="rounded border border-slate-200 bg-white p-4" aria-label="Costs">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-sm font-semibold text-slate-700">
          Costs{data ? ` · ${data.carrierName}` : ''}
        </h2>
        <Link
          to={MATH_HOUSE_PATH[softphone]}
          className="text-sm font-medium text-indigo-700 underline"
        >
          Math House: last 30 days →
        </Link>
      </div>

      {error && !data && (
        <p className="mt-2 text-sm text-red-700" role="alert">
          {error instanceof ApiError && error.status === 404
            ? 'The cost service is not deployed on the carrier-portal API yet.'
            : `Costs unavailable: ${(error as Error).message}`}
        </p>
      )}
      {!data && !error && <p className="mt-2 text-sm text-slate-500">Reading the balance…</p>}

      {data && (
        <CostBody data={data} now={now} call={call} lastCall={lastCall} stale={Boolean(error)} />
      )}
    </section>
  );
}

/** When the call was placed, answered (null: not yet, or never) and ended. */
interface CallTimes {
  start: number;
  answered: number | null;
  end: number | null;
}

/** Seconds talked and seconds since the call was placed, at `at`. */
function durations(call: CallTimes, at: number): { talk: number; leg: number } {
  return {
    talk: call.answered === null ? 0 : Math.max(0, (at - call.answered) / 1000),
    leg: Math.max(0, (at - call.start) / 1000),
  };
}

function CostBody({
  data,
  now,
  call,
  lastCall,
  stale,
}: {
  data: CostLiveDto;
  now: number;
  call: CallTimes | null;
  lastCall: CallTimes | null;
  stale: boolean;
}) {
  const { balance, rate, lastCharge } = data;
  const readAt = new Date(balance.fetchedAt).getTime();
  const age = Math.max(0, (now - readAt) / 1000);
  const live = call ? durations(call, now) : null;
  const estimate = rate && live ? estimateCall(rate, live.talk, live.leg) : null;
  // The last call's estimate stands until the carrier posts a charge for it: one that
  // started no earlier than the call was placed (carriers stamp the start of dialling).
  const posted =
    lastCall !== null &&
    lastCharge !== null &&
    !lastCharge.pending &&
    new Date(lastCharge.at).getTime() >= lastCall.start - 5_000;
  const done = lastCall ? durations(lastCall, lastCall.end ?? now) : null;
  const ended = rate && done && !posted ? estimateCall(rate, done.talk, done.leg) : null;
  const pendingSpend = estimate?.billedNow ?? ended?.billedNow ?? 0;
  const sameCurrency = rate?.currency === balance.currency;

  return (
    <div className="mt-2 space-y-3 text-sm">
      {data.flatRate && <p className="text-slate-700">{data.flatRate}</p>}

      {!data.flatRate && (
        <div>
          <div className="flex flex-wrap items-baseline gap-x-3">
            <span className="text-slate-500">Balance</span>
            <span
              className="font-mono text-2xl font-semibold text-slate-900"
              data-testid="cost-balance"
            >
              {balance.amount === null ? '—' : formatMoney(balance.amount, balance.currency)}
            </span>
            {balance.amount !== null && pendingSpend > 0 && sameCurrency && (
              <span className="font-mono text-slate-700">
                ≈ {formatMoney(balance.amount - pendingSpend, balance.currency)}{' '}
                <span className="font-sans text-xs uppercase text-amber-700">estimate</span>
              </span>
            )}
          </div>
          {balance.error ? (
            <p className="text-amber-800">{balance.error}</p>
          ) : (
            <p className="font-mono text-xs text-slate-500">
              read from {balance.source} at {formatClockMs(balance.fetchedAt)} · {age.toFixed(1)} s
              ago · re-read every {POLL_MS / 1000} s
              {stale ? ' · last re-read failed, showing the previous one' : ''}
            </p>
          )}
        </div>
      )}

      {call && live && (
        <div className="rounded border border-amber-200 bg-amber-50 p-3" aria-live="off">
          <p className="font-medium text-amber-900">
            This call:{' '}
            <span className="font-mono">
              {call.answered === null ? `ringing ${clock(live.leg)}` : clock(live.talk)}
            </span>
            {estimate && (
              <>
                {' '}
                · <span className="font-mono">
                  {formatMoney(estimate.running, rate!.currency)}
                </span>{' '}
                so far · billed if you hang up now:{' '}
                <span className="font-mono">{formatMoney(estimate.billedNow, rate!.currency)}</span>{' '}
                <span className="text-xs uppercase">estimate</span>
              </>
            )}
          </p>
          {estimate ? (
            <ul className="mt-1 font-mono text-xs text-amber-900">
              {estimate.math.map((m) => (
                <li key={m}>{m}</li>
              ))}
            </ul>
          ) : (
            <p className="mt-1 text-xs text-amber-900">
              No rate known for this destination yet: the estimate starts after a first call there
              is billed.
            </p>
          )}
        </div>
      )}

      {ended && done && ended.billedNow > 0 && (
        <p className="rounded border border-amber-200 bg-amber-50 p-2 text-amber-900">
          Last call ({done.talk > 0 ? `${clock(done.talk)} talked` : 'not answered'}): about{' '}
          <span className="font-mono">{formatMoney(ended.billedNow, rate!.currency)}</span>{' '}
          <span className="text-xs uppercase">estimate</span>, until {data.carrierName} posts the
          charge.
        </p>
      )}

      {rate && (
        <p className="text-xs text-slate-500">
          Rate: {formatMoney(rate.perMinute, rate.currency)}/min, {stepText(rate.incrementSec)} (
          {rate.source})
          {rate.extras
            .map((e) => ` + ${e.label} ${formatMoney(e.perMinute, rate.currency)}/min`)
            .join('')}
          .
        </p>
      )}

      {data.lastChargeError ? (
        <p className="text-amber-800">Last charge unavailable: {data.lastChargeError}</p>
      ) : (
        !data.flatRate && <LastCharge bundle={lastCharge} />
      )}
    </div>
  );
}

function LastCharge({ bundle }: { bundle: CostChargeBundleDto | null }) {
  if (!bundle) return <p className="text-slate-500">No charges in the last 30 days.</p>;
  return (
    <div>
      <p className="text-slate-700">
        <span className="text-slate-500">Last charge</span> · {new Date(bundle.at).toLocaleString()}{' '}
        · <span className="font-medium">{bundle.title}</span>
      </p>
      <table className="mt-1 w-full text-xs">
        <tbody>
          {bundle.lines.map((l, i) => (
            <tr key={`${l.label}-${i}`} className="border-t border-slate-100 align-top">
              <td className="py-1 pr-2 text-slate-700">{l.label}</td>
              <td className="py-1 text-right font-mono text-slate-900">{l.math}</td>
            </tr>
          ))}
          <tr className="border-t border-slate-300">
            <td className="py-1 pr-2 font-semibold text-slate-700">
              Total{bundle.pending ? ' so far' : ''}
            </td>
            <td className="py-1 text-right font-mono font-semibold text-slate-900">
              {formatMoney(bundle.total, bundle.currency)}
            </td>
          </tr>
        </tbody>
      </table>
      {(bundle.note || bundle.pending) && (
        <p className="mt-1 text-xs text-amber-800">
          {bundle.note ?? "Some of this isn't priced by the carrier yet; the total will change."}
        </p>
      )}
    </div>
  );
}
