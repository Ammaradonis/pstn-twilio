import type { CostLineDto, CostMoneyDto, CostSoftphone, MathHouseDto } from '@pstn-twilio/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import { ApiError } from '../lib/api-client';
import { useAuthStore } from '../lib/auth-store';
import { costsApi, formatMoney } from '../lib/costs-api';

const NAMES: Record<CostSoftphone, string> = {
  twilio: 'Twilio',
  bulkvs: 'BulkVS',
  signalwire: 'SignalWire',
  voipms: 'VoIP.ms',
  telnyx: 'Telnyx',
  magenta: 'Magenta eSIM',
};

/** "$186.35 + €14.196": totals per currency, never converted into one another. */
function sum(totals: CostMoneyDto[]): string {
  return totals.length
    ? totals.map((t) => formatMoney(t.amount, t.currency)).join(' + ')
    : formatMoney(0, 'USD');
}

function day(iso: string): string {
  return new Date(`${iso}T00:00:00Z`).toLocaleDateString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

/**
 * The Math House: the last 30 days of one softphone as simple arithmetic. Every
 * line is "quantity × unit price = amount" from the carrier's own records, the
 * servers the softphone runs on are prorated by the hour, and the itemised
 * charges underneath are the boring details the totals are made of.
 */
export function MathHousePage({ softphone }: { softphone: CostSoftphone }) {
  const role = useAuthStore((state) => state.user?.role);
  const allowed = role === 'OWNER' || role === 'ADMIN';
  const queryClient = useQueryClient();
  const [refreshing, setRefreshing] = useState(false);
  const house = useQuery({
    queryKey: ['math-house', softphone],
    queryFn: () => costsApi.mathHouse(softphone),
    enabled: allowed,
    staleTime: 5 * 60_000,
    retry: false,
  });

  async function refresh() {
    setRefreshing(true);
    try {
      queryClient.setQueryData(
        ['math-house', softphone],
        await costsApi.mathHouse(softphone, true),
      );
    } catch {
      await house.refetch();
    } finally {
      setRefreshing(false);
    }
  }

  return (
    <div className="mx-auto max-w-5xl space-y-4 p-4">
      <header className="flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <h1 className="text-xl font-semibold text-slate-900">Math House · {NAMES[softphone]}</h1>
          <p className="text-sm text-slate-500">
            The last 30 days of this softphone, as simple math: the carrier&apos;s own figures, plus
            the servers its calls run through.
          </p>
        </div>
        {allowed && (
          <button
            type="button"
            onClick={() => void refresh()}
            disabled={refreshing || house.isFetching}
            className="rounded border border-slate-300 px-3 py-1.5 text-sm font-medium hover:bg-slate-50 disabled:opacity-60"
          >
            {refreshing || house.isFetching ? 'Counting…' : 'Recount now'}
          </button>
        )}
      </header>

      {!allowed && (
        <p className="text-sm text-slate-600">Costs are shown to owners and admins only.</p>
      )}
      {allowed && house.isLoading && (
        <p className="text-sm text-slate-500">Reading 30 days of records from the carrier…</p>
      )}
      {allowed && house.error && !house.data && (
        <p className="text-sm text-red-700" role="alert">
          {house.error instanceof ApiError && house.error.status === 404
            ? 'The cost service is not deployed on the carrier-portal API yet.'
            : `Math House unavailable: ${(house.error as Error).message}`}
        </p>
      )}
      {house.data && <MathHouseBody house={house.data} />}
    </div>
  );
}

function MathHouseBody({ house }: { house: MathHouseDto }) {
  const [showAllDays, setShowAllDays] = useState(false);
  const days = showAllDays
    ? house.days
    : house.days.filter((d) => d.totals.some((t) => t.amount !== 0));
  return (
    <>
      <section className="rounded border border-slate-200 bg-white p-4">
        <p className="text-sm text-slate-500">
          {new Date(house.from).toLocaleString()} → {new Date(house.to).toLocaleString()} · counted
          at {new Date(house.generatedAt).toLocaleTimeString()}
        </p>
        <p className="mt-1 font-mono text-2xl font-semibold text-slate-900">{sum(house.totals)}</p>
        <p className="text-sm text-slate-600">
          {house.sections
            .filter((s) => s.totals.length)
            .map((s) => `${s.title} ${sum(s.totals)}`)
            .join(' + ')}
        </p>
        {house.totals.length > 1 && (
          <p className="text-xs text-slate-500">
            Dollars and euros are added up separately: the carriers bill in dollars, Hetzner in
            euros.
          </p>
        )}
      </section>

      {house.sections.map((section) => (
        <section key={section.title} className="rounded border border-slate-200 bg-white p-4">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="text-base font-semibold text-slate-800">{section.title}</h2>
            <span className="text-xs text-slate-500">from {section.source}</span>
          </div>
          {section.error && (
            <p className="mt-2 text-sm text-amber-800" role="alert">
              {section.error}
            </p>
          )}
          {!section.error && section.lines.length === 0 && (
            <p className="mt-2 text-sm text-slate-500">Nothing charged in these 30 days.</p>
          )}
          {section.lines.length > 0 && <LinesTable lines={section.lines} total={section.totals} />}
        </section>
      ))}

      {house.notes.length > 0 && (
        <section className="rounded border border-slate-200 bg-white p-4">
          <h2 className="text-base font-semibold text-slate-800">How these are counted</h2>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-slate-700">
            {house.notes.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        </section>
      )}

      <section className="rounded border border-slate-200 bg-white p-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-base font-semibold text-slate-800">Day by day</h2>
          <label className="flex items-center gap-1 text-xs text-slate-600">
            <input
              type="checkbox"
              checked={showAllDays}
              onChange={(e) => setShowAllDays(e.target.checked)}
            />
            show days with nothing charged
          </label>
        </div>
        <p className="text-xs text-slate-500">
          UTC days. Servers are spread evenly over every day.
        </p>
        <table className="mt-2 w-full text-sm">
          <tbody>
            {days.map((d) => (
              <tr key={d.day} className="border-t border-slate-100">
                <td className="py-1 pr-2 text-slate-700">{day(d.day)}</td>
                <td className="py-1 text-right font-mono text-slate-900">{sum(d.totals)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section className="rounded border border-slate-200 bg-white p-4">
        <h2 className="text-base font-semibold text-slate-800">
          Every charge (the boring details)
        </h2>
        {house.details.length === 0 ? (
          <p className="mt-2 text-sm text-slate-500">No itemised charges in these 30 days.</p>
        ) : (
          <>
            <table className="mt-2 w-full text-xs">
              <thead>
                <tr className="text-left text-slate-500">
                  <th className="py-1 pr-2 font-medium">When</th>
                  <th className="py-1 pr-2 font-medium">What</th>
                  <th className="py-1 text-right font-medium">Math</th>
                </tr>
              </thead>
              <tbody>
                {house.details.map((d, i) => (
                  <tr key={`${d.at}-${i}`} className="border-t border-slate-100 align-top">
                    <td className="whitespace-nowrap py-1 pr-2 text-slate-500">
                      {new Date(d.at).toLocaleString()}
                    </td>
                    <td className="py-1 pr-2 text-slate-700">{d.label}</td>
                    <td className="py-1 text-right font-mono text-slate-900">{d.math}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {house.detailsOmitted > 0 && (
              <p className="mt-2 text-xs text-slate-500">
                The newest {house.details.length} are listed;{' '}
                {house.detailsOmitted.toLocaleString()} older ones are counted in the totals above
                but not listed here.
              </p>
            )}
          </>
        )}
      </section>
    </>
  );
}

function LinesTable({ lines, total }: { lines: CostLineDto[]; total: CostMoneyDto[] }) {
  return (
    <table className="mt-2 w-full text-sm">
      <tbody>
        {lines.map((l, i) => (
          <tr key={`${l.label}-${i}`} className="border-t border-slate-100 align-top">
            <td className="py-1.5 pr-2 text-slate-700">
              {l.label}
              {l.note && <div className="text-xs text-slate-500">{l.note}</div>}
            </td>
            <td className="py-1.5 text-right font-mono text-slate-900">{l.math}</td>
          </tr>
        ))}
        <tr className="border-t border-slate-300">
          <td className="py-1.5 pr-2 font-semibold text-slate-800">Total</td>
          <td className="py-1.5 text-right font-mono font-semibold text-slate-900">{sum(total)}</td>
        </tr>
      </tbody>
    </table>
  );
}
