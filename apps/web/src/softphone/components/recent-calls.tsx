import { WS_EVENTS, type SoftphoneCallDto, type WsSoftphoneSyncEvent } from '@pstn-twilio/shared';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';

import { formatPhone } from '../../lib/format';
import { getSocket } from '../../lib/realtime';
import { softphoneApi } from '../lib/softphone-api';
import { describeSoftphoneError } from '../lib/softphone-errors';
import { mapToPortalState } from '../pages/calls';

import { formatDuration, labelFor } from './call-controls';

export const RECENT_CALLS_KEY = ['softphone', 'calls', 'recent'] as const;
const PAGE_SIZE = 10;

export interface RecentCallsProps {
  /** Puts a number into the dial field. Never places the call. */
  onUseNumber: (e164: string) => void;
  /** Contact names by E.164, when the account has contacts. */
  contactNames?: Map<string, string>;
  /** False while the softphone service itself is unreachable; avoids a second error. */
  enabled: boolean;
  /** Disables "Call back" while a call is in progress. */
  busy: boolean;
}

/**
 * Recent calls on the softphone line, newest first, from `GET /softphone/calls`.
 * Live: the API pushes `softphone.call.updated` and `softphone.sync`, and the
 * list refetches on either.
 */
export function RecentCalls({ onUseNumber, contactNames, enabled, busy }: RecentCallsProps) {
  const queryClient = useQueryClient();
  const calls = useInfiniteQuery({
    queryKey: RECENT_CALLS_KEY,
    queryFn: ({ pageParam }) => softphoneApi.calls({ limit: PAGE_SIZE, cursor: pageParam }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    enabled,
    retry: (count, error) =>
      count < 2 && describeSoftphoneError(error, 'load recent calls').kind === 'network',
  });

  useEffect(() => {
    if (!enabled) return undefined;
    const socket = getSocket();
    const refresh = () => void queryClient.invalidateQueries({ queryKey: RECENT_CALLS_KEY });
    const onSync = (event: WsSoftphoneSyncEvent) => {
      if (event?.kinds?.includes('calls')) refresh();
    };
    socket.on(WS_EVENTS.SOFTPHONE_CALL_UPDATED, refresh);
    socket.on(WS_EVENTS.SOFTPHONE_SYNC, onSync);
    return () => {
      socket.off(WS_EVENTS.SOFTPHONE_CALL_UPDATED, refresh);
      socket.off(WS_EVENTS.SOFTPHONE_SYNC, onSync);
    };
  }, [enabled, queryClient]);

  const items = calls.data?.pages.flatMap((page) => page.items) ?? [];
  const problem = calls.isError ? describeSoftphoneError(calls.error, 'load recent calls') : null;

  return (
    <section
      aria-labelledby="recent-calls-title"
      className="rounded-xl border border-slate-200 bg-white shadow-sm"
    >
      <header className="flex items-center justify-between border-b border-slate-100 px-4 py-3">
        <h2 id="recent-calls-title" className="text-sm font-semibold text-slate-900">
          Recent calls
        </h2>
        {enabled && (
          <button
            type="button"
            onClick={() => void calls.refetch()}
            disabled={calls.isFetching}
            className="rounded-md px-2 py-1 text-xs font-medium text-slate-600 hover:bg-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-slate-900 disabled:opacity-50"
          >
            {calls.isFetching && !calls.isLoading ? 'Refreshing…' : 'Refresh'}
          </button>
        )}
      </header>

      {!enabled ? (
        <p className="px-4 py-6 text-sm text-slate-500">
          Call history appears here once the softphone service is reachable.
        </p>
      ) : calls.isLoading ? (
        <ul
          aria-busy="true"
          aria-label="Loading recent calls"
          className="divide-y divide-slate-100"
        >
          {[0, 1, 2].map((row) => (
            <li key={row} className="flex items-center gap-3 px-4 py-3">
              <div className="h-8 w-8 animate-pulse rounded-full bg-slate-100" />
              <div className="flex-1 space-y-1.5">
                <div className="h-3 w-32 animate-pulse rounded bg-slate-100" />
                <div className="h-3 w-20 animate-pulse rounded bg-slate-100" />
              </div>
            </li>
          ))}
        </ul>
      ) : problem ? (
        <div role="alert" className="px-4 py-4 text-sm">
          <p className="text-rose-800">{problem.message}</p>
          <button
            type="button"
            onClick={() => void calls.refetch()}
            className="mt-2 rounded-md border border-slate-300 px-3 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-50"
          >
            Try again
          </button>
        </div>
      ) : items.length === 0 ? (
        <p className="px-4 py-6 text-sm text-slate-500">No calls on this line yet.</p>
      ) : (
        <>
          <ul className="divide-y divide-slate-100">
            {items.map((call) => (
              <RecentCallRow
                key={call.id}
                call={call}
                name={contactNames?.get(counterpartOf(call) ?? '') ?? null}
                busy={busy}
                onUseNumber={onUseNumber}
              />
            ))}
          </ul>
          {calls.hasNextPage && (
            <div className="border-t border-slate-100 px-4 py-2">
              <button
                type="button"
                onClick={() => void calls.fetchNextPage()}
                disabled={calls.isFetchingNextPage}
                className="w-full rounded-md py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-slate-900 disabled:opacity-50"
              >
                {calls.isFetchingNextPage ? 'Loading…' : 'Show older calls'}
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}

export function counterpartOf(call: SoftphoneCallDto): string | null {
  return call.direction === 'OUTBOUND' ? (call.destinationE164 ?? call.toE164) : call.fromE164;
}

function RecentCallRow({
  call,
  name,
  busy,
  onUseNumber,
}: {
  call: SoftphoneCallDto;
  name: string | null;
  busy: boolean;
  onUseNumber: (e164: string) => void;
}) {
  const number = counterpartOf(call);
  const outbound = call.direction === 'OUTBOUND';
  const portalState = mapToPortalState(call.status);
  const good = call.status === 'COMPLETED' || call.status === 'ANSWERED' || call.status === 'HELD';
  const when = new Date(call.startedAt ?? call.createdAt);
  // The line the call used: our caller ID out, the number that was called in.
  const line = outbound ? call.selectedCallerId : call.toE164;

  return (
    <li className="flex items-start gap-3 px-4 py-3">
      <span
        aria-hidden
        className={`mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-sm ${
          good ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700'
        }`}
      >
        {outbound ? '↗' : '↙'}
      </span>
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium text-slate-900">
          {name ?? (number ? formatPhone(number) : 'Unknown number')}
        </p>
        {name && number && (
          <p className="truncate font-mono text-xs text-slate-500">{formatPhone(number)}</p>
        )}
        <p className="mt-0.5 text-xs text-slate-500">
          <span>{outbound ? 'Outgoing' : 'Incoming'}</span>
          <span aria-hidden> · </span>
          <time dateTime={when.toISOString()}>
            {when.toLocaleString([], {
              month: 'short',
              day: 'numeric',
              hour: '2-digit',
              minute: '2-digit',
            })}
          </time>
          {call.durationSeconds !== null && call.answeredAt && (
            <>
              <span aria-hidden> · </span>
              <span className="tabular-nums">{formatDuration(call.durationSeconds)}</span>
            </>
          )}
        </p>
        <p className={`mt-0.5 text-xs ${good ? 'text-emerald-700' : 'text-rose-700'}`}>
          {labelFor(portalState)}
          {call.outcomeNotice && !good && (
            <span className="text-slate-500"> — {call.outcomeNotice}</span>
          )}
        </p>
        {line && <p className="mt-0.5 text-[11px] text-slate-400">Line {formatPhone(line)}</p>}
      </div>
      {number && (
        <button
          type="button"
          disabled={busy}
          onClick={() => onUseNumber(number)}
          aria-label={`Call back ${name ?? formatPhone(number)}`}
          className="shrink-0 rounded-md border border-slate-300 px-2.5 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-slate-900 disabled:cursor-not-allowed disabled:opacity-40"
        >
          Call back
        </button>
      )}
    </li>
  );
}
