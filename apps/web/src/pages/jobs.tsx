import type { JobDto, JobHost, JobHostStatusDto, JobsDto } from '@pstn-twilio/shared';
import { isPhoneJob } from '@pstn-twilio/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';

import { ApiError, api } from '../lib/api-client';

/**
 * The Jobs dashboard: every background job that runs on the owner's PC, and a
 * "Run on server" switch for the ones that can move to the FreeSWITCH server. The
 * switch is the only thing that sends a job to the server; off (the default), the
 * job stays on the PC.
 */

const HOST_LABEL: Record<JobHost, string> = { pc: 'PC', server: 'Server' };

/** A report older than this means the runner on that host isn't reporting. */
const STALE_MS = 5 * 60_000;

function ago(iso: string, now: number): string {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 60) return `${s} s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
}

function stateStyle(status: JobHostStatusDto, now: number): { dot: string; label: string } {
  if (now - Date.parse(status.at) > STALE_MS)
    return { dot: 'bg-slate-300', label: 'Not reporting' };
  switch (status.state) {
    case 'running':
      return { dot: 'bg-emerald-500', label: 'Running' };
    case 'waiting':
      return { dot: 'bg-amber-500', label: 'Waiting' };
    case 'standing-by':
      return { dot: 'bg-slate-400', label: 'Standing by' };
    case 'stopped':
      return { dot: 'bg-slate-400', label: 'Stopped' };
    default:
      return { dot: 'bg-rose-500', label: 'Error' };
  }
}

function HostStatus({ job, host, now }: { job: JobDto; host: JobHost; now: number }) {
  const status = job.hosts.find((h) => h.host === host);
  if (!status) {
    return (
      <div className="text-xs text-slate-500">
        <span className="font-medium text-slate-700">{HOST_LABEL[host]}:</span> no report yet
      </div>
    );
  }
  const style = stateStyle(status, now);
  return (
    <div className="text-xs text-slate-600">
      <span className="inline-flex items-center gap-1.5">
        <span className={`h-2 w-2 rounded-full ${style.dot}`} aria-hidden="true" />
        <span className="font-medium text-slate-700">{HOST_LABEL[host]}:</span> {style.label}
      </span>{' '}
      <span className="text-slate-400">· {ago(status.at, now)}</span>
      {status.detail && <div className="mt-0.5 break-words text-slate-500">{status.detail}</div>}
    </div>
  );
}

function ServerSwitch({
  job,
  busy,
  onChange,
}: {
  job: JobDto;
  busy: boolean;
  onChange: (runOn: JobHost) => void;
}) {
  const on = job.runOn === 'server';
  const labelId = `job-${job.id}-label`;
  if (!job.serverCapable) {
    return <span className="text-xs font-medium text-slate-500">PC only</span>;
  }
  return (
    <div className="flex items-center gap-2">
      <span id={labelId} className="text-xs font-medium text-slate-700">
        Run on server
      </span>
      <button
        type="button"
        role="switch"
        aria-checked={on}
        aria-labelledby={labelId}
        aria-label={`Run ${job.name} on the server`}
        disabled={busy}
        onClick={() => onChange(on ? 'pc' : 'server')}
        className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-60 ${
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
  );
}

/** The A20e switch: off means the PC must not use the phone for this job. */
function PhoneSwitch({
  job,
  busy,
  onChange,
}: {
  job: JobDto;
  busy: boolean;
  onChange: (on: boolean) => void;
}) {
  const on = job.phoneOn;
  const labelId = `job-${job.id}-phone`;
  return (
    <div className="flex items-center gap-2">
      <span id={labelId} className="text-xs font-medium text-slate-700">
        A20e
      </span>
      <button
        type="button"
        role="switch"
        aria-checked={on}
        aria-labelledby={labelId}
        aria-label={`Use the Galaxy A20e for ${job.name}`}
        disabled={busy}
        onClick={() => onChange(!on)}
        className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-60 ${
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
  );
}

/** Where the job is right now, in words: the switch says where it should be. */
function whereNow(job: JobDto, now: number): string {
  const holder =
    job.lease.host && job.lease.until && Date.parse(job.lease.until) > now ? job.lease.host : null;
  if (holder && holder !== job.runOn) {
    return `Moving to the ${job.runOn === 'server' ? 'server' : 'PC'}: waiting for the ${
      holder === 'pc' ? 'PC' : 'server'
    } to stop it and hand over its progress.`;
  }
  if (holder) return `Running on the ${holder === 'pc' ? 'PC' : 'server'}.`;
  return `Runs on the ${job.runOn === 'pc' ? 'PC' : 'server'} at its next start.`;
}

function JobRow({
  job,
  now,
  busy,
  onChange,
  onPhone,
}: {
  job: JobDto;
  now: number;
  busy: boolean;
  onChange: (runOn: JobHost) => void;
  onPhone: (on: boolean) => void;
}) {
  return (
    <li className="rounded border border-slate-200 bg-white p-4">
      <div className="flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-semibold text-slate-700">{job.name}</h2>
          <p className="mt-1 text-sm text-slate-600">{job.does}</p>
          <p className="mt-1 text-xs text-slate-500">{job.schedule}</p>
        </div>
        {job.serverCapable ? (
          <ServerSwitch job={job} busy={busy} onChange={onChange} />
        ) : isPhoneJob(job.id) ? (
          <PhoneSwitch job={job} busy={busy} onChange={onPhone} />
        ) : (
          <span className="text-xs font-medium text-slate-500">PC only</span>
        )}
      </div>
      <div className="mt-3 grid gap-2 border-t border-slate-100 pt-3 sm:grid-cols-2">
        <HostStatus job={job} host="pc" now={now} />
        {job.serverCapable && <HostStatus job={job} host="server" now={now} />}
      </div>
      {job.serverCapable ? (
        <>
          <p className="mt-2 text-xs text-slate-600">{whereNow(job, now)}</p>
          {job.serverNote && <p className="mt-1 text-xs text-slate-500">{job.serverNote}</p>}
        </>
      ) : (
        <p className="mt-2 text-xs text-slate-500">
          {job.pcOnlyReason}
          {isPhoneJob(job.id) &&
            (job.phoneOn
              ? ' The A20e switch is on.'
              : ' The A20e switch is off: the PC leaves the phone alone for this job.')}
        </p>
      )}
    </li>
  );
}

export function JobsPage() {
  const queryClient = useQueryClient();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 5000);
    return () => window.clearInterval(id);
  }, []);

  const jobs = useQuery({
    queryKey: ['jobs'],
    queryFn: () => api.jobs.list(),
    refetchInterval: 10_000,
  });

  const place = useMutation({
    mutationFn: ({ job, runOn }: { job: string; runOn: JobHost }) => api.jobs.place(job, runOn),
    onSuccess: (data: JobsDto) => queryClient.setQueryData(['jobs'], data),
  });

  const phone = useMutation({
    mutationFn: ({ job, on }: { job: string; on: boolean }) => api.jobs.phone(job, on),
    onSuccess: (data: JobsDto) => queryClient.setQueryData(['jobs'], data),
  });

  const reset = useMutation({
    mutationFn: () => api.jobs.resetQuotas(),
    onSuccess: (data: JobsDto) => queryClient.setQueryData(['jobs'], data),
  });

  const server = jobs.data?.server;
  const quota = jobs.data?.quotaReset;
  const forbidden = jobs.error instanceof ApiError && jobs.error.status === 403;
  const appliedBy = (quota?.applied ?? []).map((a) => (a.host === 'pc' ? 'PC' : 'server'));

  return (
    <section className="space-y-4">
      <header>
        <h1 className="text-2xl font-semibold">Jobs</h1>
        <p className="mt-1 text-sm text-slate-600">
          The background jobs that run on your PC. Turn on “Run on server” to move a job to the
          FreeSWITCH server and take its memory load off the PC; turn it off to bring the job back.
          A job only moves when its switch is on, and it never runs in both places at once: the side
          that has it stops first and hands its progress over.
        </p>
        <p className="mt-1 text-sm text-slate-600">
          The jobs that drive the Galaxy A20e have an “A20e” switch instead: off means the PC leaves
          the phone alone for that job. Every host keeps its own daily quota, so one switch — “Reset
          all daily quotas” — resets the PC’s, the server’s and the phone’s together.
        </p>
      </header>

      <div className="flex flex-wrap items-center gap-3 rounded border border-slate-200 bg-white p-3">
        <button
          type="button"
          onClick={() => reset.mutate()}
          disabled={reset.isPending || jobs.isPending}
          className="rounded bg-slate-800 px-3 py-1.5 text-sm font-medium text-white hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {reset.isPending ? 'Resetting…' : 'Reset all daily quotas'}
        </button>
        <span className="text-xs text-slate-500">
          {quota?.requestedAt
            ? `Asked ${ago(quota.requestedAt, now)}; ${
                appliedBy.length
                  ? `applied by the ${appliedBy.join(' and ')}`
                  : 'each host applies it on its next round'
              }.`
            : 'Resets the day’s search, phone and social counts on every host. Pauses and saved sessions are left alone.'}
        </span>
        {reset.isError && (
          <span role="alert" className="text-xs text-rose-700">
            {reset.error instanceof Error ? reset.error.message : 'The reset did not go through.'}
          </span>
        )}
      </div>

      {server && (
        <p className="text-xs text-slate-500">
          Server memory free: {(server.memAvailableMb / 1024).toFixed(1)} GB of{' '}
          {(server.memTotalMb / 1024).toFixed(1)} GB · {ago(server.at, now)}. The server starts a
          job only when it has the memory for it, so calls on FreeSWITCH always come first.
        </p>
      )}

      {jobs.isPending && <p className="text-sm text-slate-500">Loading jobs…</p>}
      {jobs.isError && (
        <p
          role="alert"
          className="rounded border border-rose-200 bg-rose-50 p-3 text-sm text-rose-800"
        >
          {forbidden ? 'Only the owner can see and move the jobs.' : 'Could not load the jobs.'}
        </p>
      )}
      {place.isError && (
        <p
          role="alert"
          className="rounded border border-rose-200 bg-rose-50 p-3 text-sm text-rose-800"
        >
          {place.error instanceof Error ? place.error.message : 'The switch did not save.'}
        </p>
      )}

      {jobs.data && (
        <ul className="space-y-3">
          {jobs.data.jobs.map((job) => (
            <JobRow
              key={job.id}
              job={job}
              now={now}
              busy={place.isPending || phone.isPending}
              onChange={(runOn) => place.mutate({ job: job.id, runOn })}
              onPhone={(on) => phone.mutate({ job: job.id, on })}
            />
          ))}
        </ul>
      )}
    </section>
  );
}
