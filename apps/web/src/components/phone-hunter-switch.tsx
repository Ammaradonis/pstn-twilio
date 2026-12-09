/**
 * "Phone Hunter" switch for the selected sheet tab (Dial page, every softphone).
 *
 * The sheet's phoneNumber column holds the number Google's Business Profile
 * carries. This is the hunt for the school's other numbers — the front desk, the
 * owner's mobile, a second branch, a WhatsApp line — from the same sources the
 * email finder reads: the school's own site and its tap-to-call links, its
 * Facebook and Instagram profiles, free Google and Brave searches, business
 * listings, and the federations and associations that list member schools.
 *
 * On = the tab's phone job runs; off = it is paused. The switch is the job's
 * state on the server, so it is the same on every device and every softphone's
 * Dial page. Numbers go into the tab's morePhoneNumbers column (up to 10 per
 * cell, comma-separated), and its rows wait behind the address hunt.
 *
 * "Add to every sheet" writes that column's header into every tab of
 * "U.S. Conquest" that lacks it, which is what makes the column exist before a
 * hunt has filled it.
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

export function PhoneHunterSwitch({ spreadsheetId, sheetTitle }: Props) {
  const queryClient = useQueryClient();
  const key = ['phone-hunter', spreadsheetId, sheetTitle];

  const status = useQuery({
    queryKey: key,
    queryFn: () => api.phoneHunter.status(spreadsheetId, sheetTitle),
    // Poll only while it runs, so a tab with Phone Hunter off is quiet.
    refetchInterval: (q) => (q.state.data?.status === 'RUNNING' ? 15_000 : false),
    retry: false,
  });

  const start = useMutation({
    mutationFn: () => api.phoneHunter.start(spreadsheetId, sheetTitle),
    onSuccess: (data) => queryClient.setQueryData(key, data),
  });
  const pause = useMutation({
    mutationFn: (jobId: string) => api.phoneHunter.setRunning(jobId, 'pause'),
    onSuccess: (data) => queryClient.setQueryData(key, data),
  });
  const prepare = useMutation({
    mutationFn: () => api.sheets.morePhoneNumbers(),
    onSuccess: () => {
      // The selected tab's state may name the column now; a fresh read says so.
      void queryClient.invalidateQueries({ queryKey: key });
    },
  });

  const s: EmailFinderStatusDto | undefined = status.data;
  const on = s?.status === 'RUNNING' || s?.status === 'DONE';

  // A tab picked while Phone Hunter is on: queue the rows that gained a number
  // since it last ran. Once per selection (the component is keyed by tab).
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

  const p = s?.phones;
  const total = s?.total ?? 0;
  const done = s?.done ?? 0;
  const pct = total ? Math.round((done / total) * 100) : 0;
  const skipped = p?.full
    ? ` ${plural(p.full, 'row already holds', 'rows already hold')} ${p.cellLimit} numbers.`
    : '';

  let summary: string;
  if (status.isLoading) summary = 'loading…';
  else if (!s?.jobId)
    summary = 'off. Finds the numbers a school publishes beyond its phoneNumber cell.';
  else if (total === 0)
    summary = `${on ? 'on' : 'off'}: no row needs it.${skipped || ' No row has a number yet.'}`;
  else
    summary =
      `${on ? '' : 'off · '}${n(done)} of ${plural(total, 'row', 'rows')} hunted · ` +
      `${plural(p?.numbersAdded, 'new number', 'new numbers')} on ${plural(s.found, 'row', 'rows')}`;

  const prepared = prepare.data;
  const prepareLabel = prepare.isPending
    ? 'Adding the column…'
    : prepared
      ? prepared.created > 0
        ? `Added to ${plural(prepared.created, 'sheet', 'sheets')}`
        : 'Every U.S. Conquest sheet has it'
      : 'Add to every U.S. Conquest sheet';

  return (
    <div className="space-y-1 rounded border border-slate-100 bg-slate-50 px-3 py-2 text-xs text-slate-700">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p>
            <span id="phone-hunter-label" className="font-medium">
              Phone Hunter:
            </span>{' '}
            {summary}
          </p>
          <p id="phone-hunter-hint" className="text-slate-500">
            {on
              ? `Numbers go into the morePhoneNumbers column, up to 10 per cell, after any already there.${skipped}`
              : 'Reads the school’s website, Facebook and Instagram, Google and Brave searches, and its federation pages. Nothing in the sheet is replaced.'}
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={on}
          aria-labelledby="phone-hunter-label"
          aria-describedby="phone-hunter-hint"
          title={on ? 'Turn Phone Hunter off' : 'Turn Phone Hunter on'}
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
            : p?.waitingBehind
              ? `Queued behind ${plural(p.waitingBehind, 'row', 'rows')} of the address hunt: those go first.`
              : 'Running on your PC in the background.'}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => prepare.mutate()}
          disabled={prepare.isPending}
          title="Write the morePhoneNumbers header into every tab of U.S. Conquest that lacks it"
          className="rounded border border-slate-300 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-60"
        >
          {prepareLabel}
        </button>
        {p && p.withoutNewNumbers > 0 && (
          <span className="text-slate-500">
            {plural(p.withoutNewNumbers, 'row had', 'rows had')} nothing new
          </span>
        )}
      </div>

      {error && (
        <p className="text-rose-700">
          Phone Hunter: {error instanceof Error ? error.message : 'could not reach the server'}
        </p>
      )}

      {prepare.error && (
        <p className="text-rose-700">
          Phone Hunter column:{' '}
          {prepare.error instanceof Error ? prepare.error.message : 'could not reach the server'}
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
