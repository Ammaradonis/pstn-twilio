import type { PhoneNumberDto } from '@pstn-twilio/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import { api } from '../lib/api-client';
import { formatPhone } from '../lib/format';

const NUMBERS_KEY = ['numbers'] as const;

function describe(number: PhoneNumberDto): string {
  if (!number.active) return 'Turned off. Reactivate the number first.';
  if (!number.capabilities.voice) return 'Twilio lists no voice capability on this number.';
  return number.inboundCallsEnabled
    ? 'Rings your browser, the assistant, or voicemail, whichever is set up.'
    : 'Callers hear a busy signal. Nothing is logged or answered.';
}

// One switch per Twilio number: whether a caller who dials it reaches you.
// Outbound calls and texts are unaffected, and the setting is stored on the
// number, so it survives redeploys and applies to the next call that rings.
export function InboundCallsSettings() {
  const queryClient = useQueryClient();
  const numbersQuery = useQuery({ queryKey: NUMBERS_KEY, queryFn: () => api.numbers.list() });
  const [savingId, setSavingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const numbers = numbersQuery.data ?? [];

  async function toggle(number: PhoneNumberDto) {
    const next = !number.inboundCallsEnabled;
    const previous = queryClient.getQueryData<PhoneNumberDto[]>(NUMBERS_KEY);
    setSavingId(number.id);
    setError(null);
    // Flip the switch immediately; the server's row replaces it on success and
    // the previous list comes back if Twilio or the API refuses.
    queryClient.setQueryData<PhoneNumberDto[]>(NUMBERS_KEY, (rows = []) =>
      rows.map((row) => (row.id === number.id ? { ...row, inboundCallsEnabled: next } : row)),
    );
    try {
      const updated = await api.numbers.update(number.id, { inboundCallsEnabled: next });
      queryClient.setQueryData<PhoneNumberDto[]>(NUMBERS_KEY, (rows = []) =>
        rows.map((row) => (row.id === updated.id ? updated : row)),
      );
    } catch (err) {
      if (previous) queryClient.setQueryData(NUMBERS_KEY, previous);
      setError(
        `Couldn't change incoming calls for ${formatPhone(number.phoneNumberE164)}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    } finally {
      setSavingId(null);
    }
  }

  return (
    <div
      className="rounded border border-slate-200 bg-white p-4 md:col-span-2"
      aria-label="Incoming calls"
    >
      <h2 className="text-sm font-semibold uppercase tracking-wide text-slate-500">
        Incoming calls
      </h2>
      <p className="mt-1 text-xs text-slate-500">
        Choose which numbers can receive calls. A number switched off gives callers a busy signal;
        the call is not logged, does not ring a device, and the AI agent does not answer it.
        Outbound calls and texts work either way.
      </p>

      {numbersQuery.isLoading && (
        <p className="mt-3 text-xs text-slate-500">Checking your numbers…</p>
      )}
      {numbersQuery.isError && (
        <p role="alert" className="mt-3 text-xs text-rose-700">
          Couldn&apos;t load your numbers: {(numbersQuery.error as Error).message}
        </p>
      )}
      {numbersQuery.isSuccess && numbers.length === 0 && (
        <p className="mt-3 text-xs text-slate-500">
          No Twilio numbers yet. Buy one and its incoming calls switch appears here.
        </p>
      )}

      <ul className="mt-3 divide-y divide-slate-100">
        {numbers.map((number) => {
          const label = formatPhone(number.phoneNumberE164);
          return (
            <li key={number.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
              <div className="min-w-0">
                <p className="text-sm text-slate-800">
                  <span className="font-mono">{label}</span>
                  {number.friendlyName && number.friendlyName !== number.phoneNumberE164 && (
                    <span className="ml-2 text-xs text-slate-500">{number.friendlyName}</span>
                  )}
                </p>
                <p className="text-xs text-slate-500">{describe(number)}</p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={number.inboundCallsEnabled}
                aria-label={`Accept incoming calls on ${label}`}
                disabled={savingId !== null || !number.active || !number.capabilities.voice}
                onClick={() => void toggle(number)}
                className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full disabled:opacity-60 ${
                  number.inboundCallsEnabled ? 'bg-emerald-600' : 'bg-slate-300'
                }`}
              >
                <span
                  aria-hidden="true"
                  className={`inline-block h-5 w-5 rounded-full bg-white shadow ${
                    number.inboundCallsEnabled ? 'translate-x-5' : 'translate-x-0.5'
                  }`}
                />
              </button>
            </li>
          );
        })}
      </ul>

      {error && (
        <p role="alert" className="mt-3 text-xs text-rose-700">
          {error}
        </p>
      )}

      <p className="mt-3 text-xs text-slate-400">
        Twilio sends each call to the number&apos;s own Voice URL. If that URL points somewhere else
        — the AI agent&apos;s Vapi endpoint, for instance — that service answers the call and this
        switch has nothing to do.
      </p>
    </div>
  );
}
