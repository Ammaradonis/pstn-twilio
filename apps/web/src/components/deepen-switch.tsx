/**
 * "Deepen" switch for the selected sheet tab (Dial page, every softphone).
 *
 * The email finder skips rows that already have an address. Deepen is the pass
 * for exactly those rows: the worker on the PC re-researches each one with every
 * free source and adds any new address after the ones already in the Email cell
 * (what is there, notes included, is never changed). The follow-up and Meta-ad
 * emails pick the new addresses up from the next email on.
 *
 * On = the tab's Deepen job runs; off = it is paused. The switch is the job's
 * state on the server, so it is the same on every device and every softphone's
 * Dial page. Rows the collect-every-address finder already researched are
 * skipped, and Deepen rows wait behind every row that has no address at all.
 */

import type { EmailFinderStatusDto } from '@pstn-twilio/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';

import { api } from '../lib/api-client';

interface Props {
  spreadsheetId: string;
  sheetTitle: string;
}

const n = (value: number | undefined) => (value ?? 0).toLocaleString();
const plural = (count: number | undefined, one: string, many: string) =>
  `${n(count)} ${(count ?? 0) === 1 ? one : many}`;

export function DeepenSwitch({ spreadsheetId, sheetTitle }: Props) {
  const queryClient = useQueryClient();
  const key = ['deepen', spreadsheetId, sheetTitle];

  const status = useQuery({
    queryKey: key,
    queryFn: () => api.deepen.status(spreadsheetId, sheetTitle),
    // Poll only while it runs, so a tab with Deepen off is quiet.
    refetchInterval: (q) => (q.state.data?.status === 'RUNNING' ? 15_000 : false),
    retry: false,
  });

  const start = useMutation({
    mutationFn: () => api.deepen.start(spreadsheetId, sheetTitle),
    onSuccess: (data) => queryClient.setQueryData(key, data),
  });
  const pause = useMutation({
    mutationFn: (jobId: string) => api.deepen.setRunning(jobId, 'pause'),
    onSuccess: (data) => queryClient.setQueryData(key, data),
  });

  const s: EmailFinderStatusDto | undefined = status.data;
  const on = s?.status === 'RUNNING' || s?.status === 'DONE';

  // A tab picked while Deepen is on: queue the rows that got an address since
  // it last ran. Once per selection (the component is keyed by tab).
  const requeued = useRef(false);
  useEffect(() => {
    if (on && !requeued.current) {
      requeued.current = true;
      start.mutate();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [on]);

  const busy = status.isLoading || start.isPending || pause.isPending;
  const error = start.error ?? pause.error ?? status.error;

  function toggle() {
    if (busy) return;
    requeued.current = true;
    if (on && s?.jobId) pause.mutate(s.jobId);
    else start.mutate();
  }

  const d = s?.deepen;
  const total = s?.total ?? 0;
  const done = s?.done ?? 0;
  const pct = total ? Math.round((done / total) * 100) : 0;
  const skipped = d?.alreadyDeep
    ? ` ${plural(d.alreadyDeep, 'row was', 'rows were')} already researched for every address.`
    : '';

  let summary: string;
  if (status.isLoading) summary = 'loading…';
  else if (!s?.jobId) summary = 'off. Finds more addresses for the rows that already have one.';
  else if (total === 0)
    summary = `${on ? 'on' : 'off'}: no row needs it.${skipped || ' No row has an address yet.'}`;
  else
    summary =
      `${on ? '' : 'off · '}${n(done)} of ${plural(total, 'row', 'rows')} re-researched · ` +
      `${plural(d?.addressesAdded, 'new address', 'new addresses')} on ${plural(s.found, 'row', 'rows')}`;

  return (
    <div className="space-y-1 rounded border border-slate-100 bg-slate-50 px-3 py-2 text-xs text-slate-700">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p>
            <span id="deepen-label" className="font-medium">
              Deepen:
            </span>{' '}
            {summary}
          </p>
          <p id="deepen-hint" className="text-slate-500">
            {on
              ? `New addresses go after the ones already in the Email cell, and follow-ups reach them from the next email on.${skipped}`
              : 'Re-researches every row with an address using all free sources and adds what it finds. Nothing in the cell is replaced.'}
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={on}
          aria-labelledby="deepen-label"
          aria-describedby="deepen-hint"
          title={on ? 'Turn Deepen off' : 'Turn Deepen on'}
          onClick={toggle}
          disabled={busy || (!!status.error && !s)}
          className={`relative mt-0.5 inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-60 ${
            on ? 'bg-emerald-600' : 'bg-slate-300'
          }`}
        >
          <span
            aria-hidden="true"
            className={`inline-block h-4 w-4 rounded-full bg-white shadow transition-transform ${
              on ? 'translate-x-4' : 'translate-x-0.5'
            }`}
          />
        </button>
      </div>

      {!!s?.jobId && total > 0 && (
        <div className="h-1.5 overflow-hidden rounded bg-slate-200" aria-hidden="true">
          <div
            className={`h-full transition-all ${on ? 'bg-emerald-500' : 'bg-slate-400'}`}
            style={{ width: `${pct}%` }}
          />
        </div>
      )}

      {on && done < total && (
        <p className={s?.workerOnline ? 'text-emerald-700' : 'text-amber-700'}>
          {!s?.workerOnline
            ? 'Waiting for the email finder on your PC. It starts when you log in to Windows, or run workers\\email-finder\\start-email-finder.ps1.'
            : d?.waitingBehind
              ? `Queued behind ${plural(d.waitingBehind, 'row', 'rows')} with no address yet: those go first.`
              : 'Running on your PC in the background.'}
        </p>
      )}

      {error && (
        <p className="text-rose-700">
          Deepen: {error instanceof Error ? error.message : 'could not reach the server'}
        </p>
      )}

      {!!s?.issues?.length && (
        <details className="text-amber-800">
          <summary className="cursor-pointer">Rows that need attention</summary>
          <ul className="mt-1 space-y-1">
            {s.issues.map((issue, i) => (
              <li key={i}>
                {issue.school}: {issue.note}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
