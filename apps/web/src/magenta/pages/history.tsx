import type { CallStatus } from '@pstn-twilio/shared';
import { useCallback, useEffect, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';

import { formatDate, formatPhone } from '../../lib/format';
import { clearCalls, readCalls, type MagentaCall } from '../lib/call-log';

const STATUS_LABEL: Record<CallStatus, string> = {
  INITIATED: 'Not finished',
  RINGING: 'Ringing',
  IN_PROGRESS: 'In progress',
  COMPLETED: 'Answered',
  BUSY: 'Busy',
  NO_ANSWER: 'No answer',
  FAILED: 'Failed',
  CANCELED: 'Cancelled',
};

function statusTone(status: CallStatus): string {
  switch (status) {
    case 'COMPLETED':
      return 'bg-emerald-100 text-emerald-800';
    case 'BUSY':
      return 'bg-amber-100 text-amber-800';
    case 'FAILED':
      return 'bg-rose-100 text-rose-800';
    case 'NO_ANSWER':
      return 'bg-slate-200 text-slate-700';
    default:
      return 'bg-sky-100 text-sky-800';
  }
}

function clock(seconds: number): string {
  if (seconds <= 0) return '—';
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/**
 * History: the calls this browser placed through the eSIM.
 *
 * The length and the answer are estimates — the phone app does not report back — and
 * the row says so. The statuses the user picked in the post-call panel replace the
 * estimate, and they are the same statuses the Google Sheet row carries.
 */
export function MagentaHistoryPage() {
  const [calls, setCalls] = useState<MagentaCall[]>(() => readCalls());
  const location = useLocation();

  const reload = useCallback(() => setCalls(readCalls()), []);

  // Returning from the Dial page (or from the phone app) must show the new call.
  useEffect(() => {
    reload();
  }, [location.key, reload]);

  useEffect(() => {
    function handleFocus() {
      reload();
    }
    window.addEventListener('focus', handleFocus);
    return () => window.removeEventListener('focus', handleFocus);
  }, [reload]);

  const answered = calls.filter((call) => call.status === 'COMPLETED').length;

  return (
    <section className="space-y-4">
      <header className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h1 className="text-2xl font-semibold">History</h1>
          <p className="mt-1 text-sm text-slate-600">
            Calls placed from this browser. The phone app does not report the length, so short calls
            are read as no answer and calls over 8 seconds as answered, until a status from the
            post-call panel says otherwise.
          </p>
        </div>
        {calls.length > 0 && (
          <button
            type="button"
            onClick={() => {
              if (!window.confirm('Delete every call in this browser’s history?')) return;
              clearCalls();
              reload();
            }}
            className="rounded border border-rose-300 px-3 py-1.5 text-sm font-medium text-rose-700 hover:bg-rose-50"
          >
            Clear history
          </button>
        )}
      </header>

      {calls.length === 0 ? (
        <p className="rounded border border-slate-200 bg-white p-4 text-sm text-slate-600">
          No calls yet. Place one on the{' '}
          <Link to="/magenta/dial" className="underline">
            Dial page
          </Link>
          .
        </p>
      ) : (
        <div className="rounded border border-slate-200 bg-white p-4">
          <p className="text-xs text-slate-500">
            {calls.length.toLocaleString()} calls · {answered.toLocaleString()} answered
          </p>
          <ol className="mt-2 divide-y divide-slate-100">
            {calls.map((call) => (
              <li key={call.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2">
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-mono text-sm text-slate-900">
                    {formatPhone(call.destinationE164)}
                  </span>
                  <span className="block truncate text-xs text-slate-500">
                    {formatDate(call.dialedAt)} · {clock(call.estimatedSeconds)}
                    {call.statusSource === 'estimate' ? ' (estimated)' : ''}
                    {call.statuses.length > 0 ? ` · ${call.statuses.join(', ')}` : ''}
                  </span>
                </span>
                <span
                  className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-medium ${statusTone(call.status)}`}
                >
                  {STATUS_LABEL[call.status]}
                </span>
                <Link
                  to={`/magenta/dial?to=${encodeURIComponent(call.destinationE164)}`}
                  className="shrink-0 rounded border border-slate-300 px-2.5 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                >
                  Dial again
                </Link>
              </li>
            ))}
          </ol>
        </div>
      )}
    </section>
  );
}
