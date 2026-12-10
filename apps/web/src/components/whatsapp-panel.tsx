/**
 * The WhatsApp dashboard on the Dial page.
 *
 * A run per sheet tab. Every row whose Status cell names a chosen tag gets one
 * thread per phone number — the row's own phoneNumber and every number in its
 * morePhoneNumbers cell — each with its https://wa.me/<digits> link (no "+":
 * wa.me refuses it) and that tag's four-DM sequence, paraphrased from the email
 * sequence for the same tag and personalised with what was collected about the
 * school (programme, rating, hours, owner's name).
 *
 * Sending happens on the Samsung A20e, driven by the worker on this PC: this
 * panel starts and stops the run, edits the daily limits, and shows what the
 * phone reported. WhatsApp can ban an account for outreach like this, so the
 * limits are the user's own and every DM is one chat at a time.
 */

import type {
  WhatsAppPreviewDto,
  WhatsAppSettingsDto,
  WhatsAppStatusDto,
  WhatsAppThreadDto,
  WsWhatsAppProgressEvent,
} from '@pstn-twilio/shared';
import { WHATSAPP_TAGS, WS_EVENTS, whatsappWaitLabel } from '@pstn-twilio/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';

import { api } from '../lib/api-client';
import { getSocket } from '../lib/realtime';

interface Props {
  spreadsheetId: string;
  sheetTitle: string;
}

const n = (value: number | undefined) => (value ?? 0).toLocaleString();

const STATUS_STYLE: Record<string, string> = {
  SENT: 'text-emerald-700',
  SENT_UNVERIFIED: 'text-amber-700',
  REPLIED: 'text-sky-700',
  NOT_ON_WHATSAPP: 'text-slate-500',
  INVALID_NUMBER: 'text-slate-500',
  HELD: 'text-amber-700',
  FAILED: 'text-rose-700',
  PENDING: 'text-slate-500',
  SENDING: 'text-slate-700',
};

const STATUS_LABEL: Record<string, string> = {
  SENT: 'sent',
  SENT_UNVERIFIED: 'send tapped',
  REPLIED: 'replied',
  NOT_ON_WHATSAPP: 'not on WhatsApp',
  INVALID_NUMBER: 'invalid number',
  HELD: 'needs a look',
  FAILED: 'failed',
  PENDING: 'queued',
  SENDING: 'sending',
};

export function WhatsAppPanel({ spreadsheetId, sheetTitle }: Props) {
  const queryClient = useQueryClient();
  const key = ['whatsapp', spreadsheetId, sheetTitle];
  const [open, setOpen] = useState(false);
  const [tags, setTags] = useState<string[]>([...WHATSAPP_TAGS]);
  const [previewTag, setPreviewTag] = useState<string>(WHATSAPP_TAGS[0]!);
  const [draft, setDraft] = useState<WhatsAppSettingsDto | null>(null);

  const status = useQuery({
    queryKey: key,
    queryFn: () => api.whatsapp.status(spreadsheetId, sheetTitle),
    refetchInterval: (q) => (q.state.data?.status === 'RUNNING' ? 15_000 : false),
    retry: false,
  });
  const s: WhatsAppStatusDto | undefined = status.data;
  const running = s?.status === 'RUNNING';

  // Each DM the phone sends arrives over the socket: the panel updates at once
  // instead of waiting for the next poll. A page without a socket (a test, a
  // browser whose websocket is blocked) keeps the poll, which works alone.
  useEffect(() => {
    let socket: ReturnType<typeof getSocket>;
    try {
      socket = getSocket();
    } catch {
      return;
    }
    function onProgress(payload: WsWhatsAppProgressEvent) {
      if (payload.spreadsheetId !== spreadsheetId || payload.sheetTitle !== sheetTitle) return;
      void queryClient.invalidateQueries({ queryKey: key });
    }
    socket.on(WS_EVENTS.WHATSAPP_PROGRESS, onProgress);
    return () => {
      socket.off(WS_EVENTS.WHATSAPP_PROGRESS, onProgress);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queryClient, spreadsheetId, sheetTitle]);

  // The limits form edits a draft that starts from the server's values.
  useEffect(() => {
    if (s?.settings && !draft) setDraft(s.settings);
  }, [s?.settings, draft]);

  // A tab with a run opens the panel: that is what the user came to see.
  useEffect(() => {
    if (s?.runId) setOpen(true);
  }, [s?.runId]);

  const preview = useQuery({
    queryKey: ['whatsapp-preview', spreadsheetId, sheetTitle, previewTag],
    queryFn: () => api.whatsapp.preview(spreadsheetId, sheetTitle, previewTag),
    enabled: open,
    retry: false,
  });

  const start = useMutation({
    mutationFn: () =>
      api.whatsapp.start({
        spreadsheetId,
        sheetTitle,
        tags: tags as never,
        settings: draft ?? undefined,
      }),
    onSuccess: (data) => {
      queryClient.setQueryData(key, data);
      setOpen(true);
    },
  });
  const run = useMutation({
    mutationFn: (action: 'pause' | 'resume' | 'cancel') =>
      api.whatsapp.setRunStatus(s!.runId!, action),
    onSuccess: (data) => queryClient.setQueryData(key, data),
  });
  const save = useMutation({
    mutationFn: (body: Partial<WhatsAppSettingsDto>) => api.whatsapp.saveSettings(body),
    onSuccess: (settings) => {
      setDraft(settings);
      void queryClient.invalidateQueries({ queryKey: key });
    },
  });
  const retry = useMutation({
    mutationFn: (threadId: string) => api.whatsapp.retryThread(threadId),
    onSuccess: (data) => queryClient.setQueryData(key, data),
  });

  const busy = start.isPending || run.isPending || save.isPending;
  const error = start.error ?? run.error ?? status.error ?? save.error;
  const today = s?.today;
  const pct =
    today && today.limit ? Math.min(100, Math.round((today.sent / today.limit) * 100)) : 0;

  function toggleTag(tag: string) {
    setTags((prev) => (prev.includes(tag) ? prev.filter((t) => t !== tag) : [...prev, tag]));
  }

  function set<K extends keyof WhatsAppSettingsDto>(name: K, value: WhatsAppSettingsDto[K]) {
    setDraft((prev) => (prev ? { ...prev, [name]: value } : prev));
  }

  return (
    <div className="space-y-2 rounded border border-slate-200 bg-white p-3 text-xs text-slate-700">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-sm font-semibold text-slate-800">
            WhatsApp{' '}
            <span className="font-normal text-slate-500">
              · runs on the Galaxy A20e, one chat at a time
            </span>
          </p>
          <p className="text-slate-500">
            {!s?.runId
              ? 'No run on this tab yet. Pick the statuses to message, set your limits, then start it.'
              : running
                ? `Running · ${n(today?.sent)} of ${n(today?.limit)} sent today${
                    today?.waitReason
                      ? ` · next in ${whatsappWaitLabel(today.nextAt)} (${today.waitReason})`
                      : ''
                  }`
                : `${s.status?.toLowerCase()} · ${n(today?.sent)} of ${n(today?.limit)} sent today`}
            {s?.settings.paused && (
              <span className="ml-1 font-medium text-amber-700">· held: nothing sends</span>
            )}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {s?.runId && (
            <button
              type="button"
              onClick={() => run.mutate(running ? 'pause' : 'resume')}
              disabled={busy}
              className="rounded border border-slate-300 bg-white px-2 py-0.5 hover:bg-slate-100 disabled:opacity-60"
            >
              {running ? 'Pause' : 'Resume'}
            </button>
          )}
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            aria-expanded={open}
            className="rounded border border-slate-300 bg-white px-2 py-0.5 hover:bg-slate-100"
          >
            {open ? 'Hide' : 'Dashboard'}
          </button>
        </div>
      </div>

      {/* Today, across every tab: the daily limit is the user's, not the tab's. */}
      {s && (
        <div className="space-y-1">
          <div className="h-2 overflow-hidden rounded bg-slate-200" aria-hidden="true">
            <div
              className={`h-full transition-all ${running ? 'bg-emerald-500' : 'bg-slate-400'}`}
              style={{ width: `${pct}%` }}
            />
          </div>
          <p className="text-slate-500">
            {n(today?.sent)} today · {n(today?.remaining)} left of {n(today?.limit)} ·{' '}
            {n(today?.lastHour)}/{n(today?.hourlyLimit)} this hour
            {s.workerOnline ? (
              <span className="text-emerald-700"> · phone reported in</span>
            ) : (
              <span className="text-amber-700"> · waiting for the worker on your PC</span>
            )}
          </p>
        </div>
      )}

      {open && s && (
        <div className="space-y-3 border-t border-slate-100 pt-2">
          {/* Coverage: what this tab offers a run. */}
          <p>
            <span className="font-medium">This tab:</span> {n(s.coverage.rows)} rows ·{' '}
            {n(s.coverage.rowsWithTag)} with a status tag · {n(s.coverage.numbers)} numbers (
            {n(s.coverage.primary)} own + {n(s.coverage.more)} more)
            {s.coverage.withoutTag > 0 && ` · ${n(s.coverage.withoutTag)} without a tag`}
            {s.coverage.withoutNumber > 0 && ` · ${n(s.coverage.withoutNumber)} without a number`}
            {!!s.coverage.duplicateNumbers &&
              ` · ${n(s.coverage.duplicateNumbers)} shared by another row`}
          </p>

          {/* Tags: which statuses this run messages. */}
          <div>
            <p className="font-medium">Statuses to message</p>
            <div className="mt-1 flex flex-wrap gap-1">
              {WHATSAPP_TAGS.map((tag) => {
                const on = tags.includes(tag);
                return (
                  <button
                    key={tag}
                    type="button"
                    aria-pressed={on}
                    onClick={() => toggleTag(tag)}
                    className={`rounded-full border px-2 py-0.5 ${
                      on
                        ? 'border-emerald-300 bg-emerald-50 text-emerald-800'
                        : 'border-slate-300 bg-white text-slate-500'
                    }`}
                  >
                    {tag}
                  </button>
                );
              })}
            </div>
          </div>

          {/* The limits. */}
          {draft && (
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
              <label className="block">
                <span className="text-slate-500">DMs per day</span>
                <input
                  type="number"
                  min={1}
                  max={150}
                  value={draft.dailyLimit}
                  onChange={(e) => set('dailyLimit', Number(e.target.value))}
                  className="mt-0.5 w-full rounded border border-slate-300 px-2 py-1"
                />
              </label>
              <label className="block">
                <span className="text-slate-500">per hour</span>
                <input
                  type="number"
                  min={1}
                  max={40}
                  value={draft.hourlyLimit}
                  onChange={(e) => set('hourlyLimit', Number(e.target.value))}
                  className="mt-0.5 w-full rounded border border-slate-300 px-2 py-1"
                />
              </label>
              <label className="block">
                <span className="text-slate-500">gap (seconds)</span>
                <input
                  type="number"
                  min={30}
                  max={3600}
                  value={draft.gapSeconds}
                  onChange={(e) => set('gapSeconds', Number(e.target.value))}
                  className="mt-0.5 w-full rounded border border-slate-300 px-2 py-1"
                />
              </label>
              <label className="block">
                <span className="text-slate-500">from hour</span>
                <input
                  type="number"
                  min={0}
                  max={24}
                  value={draft.windowStart}
                  onChange={(e) => set('windowStart', Number(e.target.value))}
                  className="mt-0.5 w-full rounded border border-slate-300 px-2 py-1"
                />
              </label>
              <label className="block">
                <span className="text-slate-500">to hour</span>
                <input
                  type="number"
                  min={0}
                  max={24}
                  value={draft.windowEnd}
                  onChange={(e) => set('windowEnd', Number(e.target.value))}
                  className="mt-0.5 w-full rounded border border-slate-300 px-2 py-1"
                />
              </label>
              <label className="block">
                <span className="text-slate-500">time zone</span>
                <input
                  value={draft.timeZone}
                  onChange={(e) => set('timeZone', e.target.value)}
                  className="mt-0.5 w-full rounded border border-slate-300 px-2 py-1"
                />
              </label>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => save.mutate(draft ?? {})}
              disabled={busy || !draft}
              className="rounded border border-slate-300 bg-white px-2 py-0.5 hover:bg-slate-100 disabled:opacity-60"
            >
              {save.isPending ? 'Saving…' : 'Save limits'}
            </button>
            <button
              type="button"
              onClick={() => start.mutate()}
              disabled={busy || tags.length === 0}
              className="rounded bg-emerald-700 px-3 py-1 font-medium text-white hover:bg-emerald-600 disabled:opacity-60"
            >
              {start.isPending ? 'Starting…' : s?.runId ? 'Re-scan & run' : 'Start WhatsApp run'}
            </button>
            {s?.runId && (
              <button
                type="button"
                onClick={() => run.mutate('cancel')}
                disabled={busy}
                className="rounded border border-slate-300 bg-white px-2 py-0.5 text-slate-600 hover:bg-slate-100 disabled:opacity-60"
              >
                Stop run
              </button>
            )}
            <label className="ml-auto flex items-center gap-1">
              <input
                type="checkbox"
                checked={draft?.paused ?? false}
                // A stop switch takes effect now, not on the next Save.
                onChange={(e) => {
                  set('paused', e.target.checked);
                  save.mutate({ paused: e.target.checked });
                }}
              />
              <span className="text-slate-500">hold every send</span>
            </label>
          </div>

          {/* What the phone has done. */}
          <div className="grid grid-cols-2 gap-1 sm:grid-cols-4">
            {[
              ['queued', s.totals.queued],
              ['sent', s.totals.sent],
              ['replied', s.totals.replied],
              ['not on WhatsApp', s.totals.notOnWhatsApp],
              ['invalid number', s.totals.invalidNumber],
              ['needs a look', s.totals.held],
              ['failed', s.totals.failed],
              ['finished 4/4', s.totals.finished],
            ].map(([label, value]) => (
              <p key={label as string} className="rounded bg-slate-50 px-2 py-1">
                <span className="block text-slate-500">{label as string}</span>
                <span className="font-medium text-slate-800">{n(value as number)}</span>
              </p>
            ))}
          </div>

          {/* The threads, newest first. */}
          {s.recent.length > 0 && (
            <div>
              <p className="font-medium">Last activity</p>
              <ul className="mt-1 divide-y divide-slate-100">
                {s.recent.map((thread) => (
                  <ThreadRow
                    key={thread.id}
                    thread={thread}
                    onRetry={() => retry.mutate(thread.id)}
                    retrying={retry.isPending}
                  />
                ))}
              </ul>
            </div>
          )}

          {/* The sequence, as the phone will send it. */}
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <p className="font-medium">Sequence preview</p>
              <select
                value={previewTag}
                onChange={(e) => setPreviewTag(e.target.value)}
                className="rounded border border-slate-300 px-1 py-0.5"
              >
                {WHATSAPP_TAGS.map((tag) => (
                  <option key={tag} value={tag}>
                    {tag}
                  </option>
                ))}
              </select>
              {preview.data && (
                <span className="text-slate-500">
                  {preview.data.personalised
                    ? preview.data.school
                    : 'sample (no row with this tag)'}
                </span>
              )}
            </div>
            <Preview preview={preview.data} error={preview.error} loading={preview.isFetching} />
          </div>
        </div>
      )}

      {error && (
        <p className="text-rose-700">
          WhatsApp: {error instanceof Error ? error.message : 'could not reach the server'}
        </p>
      )}
    </div>
  );
}

function ThreadRow({
  thread,
  onRetry,
  retrying,
}: {
  thread: WhatsAppThreadDto;
  onRetry: () => void;
  retrying: boolean;
}) {
  return (
    <li className="flex items-start justify-between gap-2 py-1">
      <div className="min-w-0">
        <p className="truncate">
          <span className="font-medium">{thread.school}</span>{' '}
          <span className={STATUS_STYLE[thread.status] ?? 'text-slate-600'}>
            {STATUS_LABEL[thread.status] ?? thread.status.toLowerCase()}
          </span>{' '}
          <span className="text-slate-400">· step {thread.step}/4</span>
          {thread.kind === 'more' && <span className="text-slate-400"> · another number</span>}
        </p>
        <p className="truncate text-slate-500">
          {thread.link ? (
            <a
              href={thread.link}
              target="_blank"
              rel="noreferrer"
              className="font-mono text-[11px] text-sky-700 hover:underline"
            >
              {thread.link}
            </a>
          ) : (
            `${thread.numberE164} — no link`
          )}
          {thread.linkProblem && <span className="ml-1 text-rose-700">{thread.linkProblem}</span>}
          {thread.nextAt && <span> · next in {whatsappWaitLabel(thread.nextAt)}</span>}
          {thread.note && <span className="text-amber-700"> · {thread.note}</span>}
        </p>
      </div>
      {(thread.status === 'FAILED' || thread.status === 'HELD') && (
        <button
          type="button"
          onClick={onRetry}
          disabled={retrying}
          className="shrink-0 rounded border border-slate-300 px-1.5 py-0.5 text-[11px] hover:bg-slate-50 disabled:opacity-60"
        >
          Retry
        </button>
      )}
    </li>
  );
}

function Preview({
  preview,
  error,
  loading,
}: {
  preview: WhatsAppPreviewDto | undefined;
  error: unknown;
  loading: boolean;
}) {
  if (loading && !preview) return <p className="text-slate-500">loading…</p>;
  if (error)
    return (
      <p className="text-rose-700">
        Preview: {error instanceof Error ? error.message : 'could not reach the server'}
      </p>
    );
  if (!preview) return null;
  return (
    <div className="mt-1 space-y-2">
      {preview.problems.length > 0 && (
        <p className="text-rose-700">Template: {preview.problems.join('; ')}</p>
      )}
      {preview.messages.map((dm) => (
        <div key={dm.step} className="rounded border border-slate-200 bg-slate-50 p-2">
          <p className="text-slate-500">
            DM {dm.step} · {dm.afterHours === 0 ? 'first' : `${dm.afterHours}h after the first`} ·{' '}
            {dm.chars} characters
            {dm.missing.length > 0 && (
              <span className="text-amber-700"> · no {dm.missing.join(', ')} for this row</span>
            )}
          </p>
          <p className="mt-0.5 whitespace-pre-wrap text-slate-800">
            {dm.body || '(line left out)'}
          </p>
        </div>
      ))}
    </div>
  );
}
