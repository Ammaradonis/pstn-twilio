import type { SoftphoneCallDto } from '@pstn-twilio/shared';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';

import { labelFor } from '../components/call-controls';
import { softphoneApi } from '../lib/softphone-api';

/**
 * Call history.
 *
 * Every row shows the *reason*, not just a status word. A failed call with a SIP 403
 * and a failed call with a 488 codec mismatch need completely different actions, and
 * collapsing them into "Failed" is how a quiet misconfiguration survives for weeks.
 */
export function CallsPage() {
  const calls = useQuery({
    queryKey: ['softphone', 'calls'],
    queryFn: () => softphoneApi.calls({ limit: 50 }),
    refetchInterval: 15_000,
  });

  return (
    <div className="space-y-4">
      <header>
        <h1 className="text-xl font-semibold text-slate-900">Recent calls</h1>
        <p className="mt-1 text-sm text-slate-600">
          Calls placed and received on the FreeSWITCH + BulkVS line. The console&apos;s Twilio call
          log is separate.
        </p>
      </header>

      {calls.isLoading && <p className="text-sm text-slate-500">Loading…</p>}
      {calls.isError && (
        <p className="rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-800">
          Could not load calls: {(calls.error as Error).message}
        </p>
      )}

      {calls.data?.items.length === 0 && (
        <p className="rounded-lg border border-dashed border-slate-300 px-4 py-8 text-center text-sm text-slate-500">
          No calls yet on this line.
        </p>
      )}

      {calls.data && calls.data.items.length > 0 && (
        <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
          <table className="min-w-full divide-y divide-slate-200 text-sm">
            <thead className="bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-4 py-2 font-medium">When</th>
                <th className="px-4 py-2 font-medium">Direction</th>
                <th className="px-4 py-2 font-medium">Number</th>
                <th className="px-4 py-2 font-medium">Status</th>
                <th className="px-4 py-2 font-medium">Duration</th>
                <th className="px-4 py-2 font-medium">Recording</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {calls.data.items.map((call) => (
                <CallRow key={call.id} call={call} />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function CallRow({ call }: { call: SoftphoneCallDto }) {
  const counterpart = call.direction === 'OUTBOUND' ? call.destinationE164 : call.fromE164;
  const tone =
    call.status === 'COMPLETED'
      ? 'text-emerald-700'
      : call.status === 'ANSWERED' || call.status === 'HELD'
        ? 'text-emerald-700'
        : call.status === 'INITIATED' || call.status === 'RINGING'
          ? 'text-amber-700'
          : 'text-rose-700';

  return (
    <tr className="hover:bg-slate-50">
      <td className="whitespace-nowrap px-4 py-2 text-slate-600">
        {new Date(call.createdAt).toLocaleString()}
      </td>
      <td className="px-4 py-2 text-slate-600">
        {call.direction === 'OUTBOUND' ? 'Outgoing' : 'Incoming'}
      </td>
      <td className="px-4 py-2 font-mono text-slate-900">{counterpart ?? '—'}</td>
      <td className={`px-4 py-2 ${tone}`}>
        <span className="font-medium">{labelFor(mapToPortalState(call.status))}</span>
        {call.outcomeNotice && (
          <span className="mt-0.5 block max-w-md text-xs text-slate-500">{call.outcomeNotice}</span>
        )}
        {call.sipResponseCode && (
          <span className="mt-0.5 block text-xs text-slate-400">SIP {call.sipResponseCode}</span>
        )}
      </td>
      <td className="px-4 py-2 font-mono text-slate-700">
        {call.durationSeconds === null ? '—' : `${call.durationSeconds}s`}
      </td>
      <td className="px-4 py-2">
        {call.recordingReady ? (
          <Link className="text-slate-900 underline" to="/softphone/recordings">
            Play
          </Link>
        ) : call.hasRecording ? (
          <span className="text-xs text-amber-700">Uploading</span>
        ) : (
          <span className="text-xs text-slate-400">None</span>
        )}
      </td>
    </tr>
  );
}

/** Maps the persisted status onto the portal's state vocabulary. */
export function mapToPortalState(
  status: SoftphoneCallDto['status'],
):
  | 'completed'
  | 'failed'
  | 'busy'
  | 'no-answer'
  | 'canceled'
  | 'answered'
  | 'held'
  | 'ringing'
  | 'preparing' {
  switch (status) {
    case 'ANSWERED':
      return 'answered';
    case 'HELD':
      return 'held';
    case 'RINGING':
      return 'ringing';
    case 'INITIATED':
      return 'preparing';
    case 'BUSY':
      return 'busy';
    case 'NO_ANSWER':
      return 'no-answer';
    case 'CANCELED':
      return 'canceled';
    case 'FAILED':
      return 'failed';
    default:
      return 'completed';
  }
}
