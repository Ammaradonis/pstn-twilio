import type { SignalwireCallDto } from '@pstn-twilio/shared';
import { useInfiniteQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router-dom';

import {
  formatSwDuration,
  formatSwNumber,
  SwButton,
  SwEmpty,
  SwError,
  SwPageHeader,
} from '../components/sw-ui';
import { signalwireErrorText, swApi } from '../lib/sw-api';

const STATUS_TEXT: Record<string, string> = {
  CREATED: 'Created',
  AUTHORIZED: 'Authorized',
  INITIATED: 'Dialing',
  RINGING: 'Ringing',
  EARLY_MEDIA: 'Early media',
  IN_PROGRESS: 'In progress',
  ON_HOLD: 'On hold',
  COMPLETED: 'Completed',
  BUSY: 'Busy',
  FAILED: 'Failed',
  NO_ANSWER: 'No answer',
  CANCELED: 'Canceled',
  REJECTED: 'Rejected',
};

/** Who vouches for the status shown: only `CDR` is the call server's final record. */
const SOURCE_TEXT: Record<string, string> = {
  CDR: 'Final (switch record)',
  FREESWITCH: 'Call server',
  PROVIDER: 'SignalWire',
  WATCHDOG: 'Watchdog, awaiting switch record',
  API: 'Authorized',
  DEVICE: 'Browser report only',
};

export function SwCallsPage() {
  const [q, setQ] = useState('');
  const calls = useInfiniteQuery({
    queryKey: ['signalwire', 'calls', q],
    queryFn: ({ pageParam }) => swApi.calls({ cursor: pageParam, q: q || undefined, limit: 25 }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    refetchInterval: 30_000,
  });
  const items = calls.data?.pages.flatMap((page) => page.items) ?? [];

  return (
    <div className="space-y-4">
      <SwPageHeader title="Calls">
        SignalWire calls only. The Twilio and BulkVS call logs are separate.
      </SwPageHeader>
      <input
        type="search"
        value={q}
        onChange={(event) => setQ(event.target.value.replace(/[^\d+]/g, '').slice(0, 15))}
        placeholder="Search by number"
        className="w-full max-w-xs rounded-md border-slate-300 text-sm"
        aria-label="Search calls by number"
      />
      {calls.isLoading && <p className="text-sm text-slate-500">Loading…</p>}
      {calls.isError && <SwError>Could not load calls: {signalwireErrorText(calls.error)}</SwError>}
      {calls.isSuccess && items.length === 0 && <SwEmpty>No SignalWire calls yet.</SwEmpty>}
      {items.length > 0 && (
        <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white shadow-sm">
          <table className="min-w-full divide-y divide-slate-200 text-sm">
            <thead className="bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-4 py-2 font-medium">When</th>
                <th className="px-4 py-2 font-medium">To</th>
                <th className="px-4 py-2 font-medium">From</th>
                <th className="px-4 py-2 font-medium">Result</th>
                <th className="px-4 py-2 font-medium">Answered time</th>
                <th className="px-4 py-2 font-medium">Record</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {items.map((call) => (
                <SwCallRow key={call.id} call={call} />
              ))}
            </tbody>
          </table>
        </div>
      )}
      {calls.hasNextPage && (
        <SwButton onClick={() => void calls.fetchNextPage()} disabled={calls.isFetchingNextPage}>
          {calls.isFetchingNextPage ? 'Loading…' : 'Older calls'}
        </SwButton>
      )}
    </div>
  );
}

function SwCallRow({ call }: { call: SignalwireCallDto }) {
  const echo = !call.destinationE164;
  return (
    <tr className="align-top">
      <td className="whitespace-nowrap px-4 py-2 text-slate-700">
        {new Date(call.createdAt).toLocaleString()}
      </td>
      <td className="whitespace-nowrap px-4 py-2 font-medium text-slate-900">
        {echo ? 'Echo test' : formatSwNumber(call.destinationE164)}
        {!echo && call.destinationE164 && (
          <Link
            to={`/signalwire/dial?number=${encodeURIComponent(call.destinationE164)}`}
            className="ml-2 text-xs font-normal text-emerald-700 hover:underline"
          >
            Dial
          </Link>
        )}
      </td>
      <td className="whitespace-nowrap px-4 py-2 text-slate-700">
        {echo ? '—' : formatSwNumber(call.callerIdE164)}
      </td>
      <td className="px-4 py-2">
        <p className="font-medium text-slate-900">
          {call.outcome?.title ?? STATUS_TEXT[call.status] ?? call.status}
        </p>
        {call.outcome && call.outcome.category !== 'completed' && (
          <p className="text-xs text-slate-600">{call.outcome.detail}</p>
        )}
        {call.sipResponseCode && (
          <p className="text-xs text-slate-500">
            SIP {call.sipResponseCode}
            {call.hangupCause ? ` · ${call.hangupCause}` : ''}
          </p>
        )}
      </td>
      <td className="whitespace-nowrap px-4 py-2 text-slate-700">
        {formatSwDuration(call.billableSeconds)}
      </td>
      <td className="whitespace-nowrap px-4 py-2 text-xs text-slate-500">
        {call.reconciliationStatus === 'CDR_MISSING'
          ? 'Switch record missing'
          : (SOURCE_TEXT[call.statusSource] ?? call.statusSource)}
      </td>
    </tr>
  );
}
