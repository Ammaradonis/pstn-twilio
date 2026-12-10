/**
 * Settings → Google Sheets & Gmail: the two Google connections (martial arts and
 * job portal), the time zone resolver checked against "U.S. Conquest", and the
 * scheduled follow-up emails.
 *
 * Two accounts are connected at once, each with its own OAuth client, so this
 * page shows them as two rows instead of one ambiguous "Google" status. Which
 * account a spreadsheet or an email uses is the API's decision: the job-portal
 * workbook, the CV and job applications use the job portal's account, everything
 * else the martial-arts one.
 */

import {
  SHEETS_PORTALS,
  TAG_EMAIL_TEMPLATE,
  type SheetsEmailStatus,
  type SheetsPortal,
  type SheetsPortalStatusDto,
} from '@pstn-twilio/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';

import { api } from '../lib/api-client';

const EMAIL_STATUS_LABEL: Record<SheetsEmailStatus, string> = {
  NONE: 'Not sent',
  PENDING: 'Scheduled',
  WAITING_RESEARCH: 'Waiting for email research',
  FORM_PREPARING: 'Preparing contact form',
  FORM_SENDING: 'Submitting contact form',
  SENDING: 'Sending',
  SENT: 'Sent',
  FAILED: 'Failed',
  CANCELLED: 'Cancelled',
  MANUAL: 'Contact form needs review',
  REPLIED: 'Replied, sequence stopped',
  BOUNCED: 'Every address bounced, sequence stopped',
};

export function SettingsSheets() {
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  // Read the OAuth result once, then clear it from the URL. The callback says
  // which of the two accounts was connected.
  const [oauthResult] = useState(() => ({
    connected: searchParams.get('connected') === '1',
    connectedPortal: searchParams.get('portal'),
    error: searchParams.get('error'),
  }));

  useEffect(() => {
    if (oauthResult.connected || oauthResult.error) {
      setSearchParams({}, { replace: true });
      void queryClient.invalidateQueries({ queryKey: ['sheets'] });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const status = useQuery({
    queryKey: ['sheets', 'status'],
    queryFn: () => api.sheets.status(),
    staleTime: 30_000,
  });
  // The API always answers with both, but never assume it: an older build (or a
  // failed request) still shows the flat pair.
  const portals: SheetsPortalStatusDto[] =
    status.data?.portals ??
    SHEETS_PORTALS.map((portal) => ({
      portal,
      label: portal === 'magenta' ? 'Job Portal' : 'Martial Arts',
      purpose: '',
      expectedEmail: null,
      email: portal === 'default' ? (status.data?.email ?? null) : null,
      connected: portal === 'default' && Boolean(status.data?.connected),
      configured: Boolean(status.data?.configured),
      missing: status.data?.missing ?? [],
      projectId: null,
    }));
  const anyConnected = portals.some((p) => p.connected);
  const martialArts = portals.find((p) => p.portal === 'default');

  const followUps = useQuery({
    queryKey: ['sheets', 'follow-ups'],
    queryFn: () => api.sheets.followUps(),
    enabled: anyConnected,
    refetchInterval: 60_000,
  });

  const connect = useMutation({
    mutationFn: (portal: SheetsPortal) => api.sheets.connectUrl(portal),
    onSuccess: ({ url }) => {
      window.location.href = url;
    },
  });
  const disconnect = useMutation({
    mutationFn: (portal: SheetsPortal) => api.sheets.disconnect(portal),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['sheets'] }),
  });
  const cancel = useMutation({
    mutationFn: (id: string) => api.sheets.cancelFollowUp(id),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['sheets', 'follow-ups'] }),
  });
  const tzCheck = useMutation({ mutationFn: () => api.sheets.timezoneCheck() });
  const [copied, setCopied] = useState<string | null>(null);
  // Contact-form schools: copy the rendered email and open their form.
  const sendViaForm = useMutation({
    mutationFn: async (id: string) => {
      const message = await api.sheets.followUpMessage(id);
      await navigator.clipboard.writeText(`${message.subject}

${message.body}`);
      if (message.contactFormUrl) window.open(message.contactFormUrl, '_blank', 'noopener');
      return id;
    },
    onSuccess: (id) => setCopied(id),
  });
  const markSent = useMutation({
    mutationFn: (id: string) => api.sheets.markFollowUpSent(id),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['sheets', 'follow-ups'] }),
  });

  const connectedLabel = portals.find((p) => p.portal === oauthResult.connectedPortal)?.label;

  return (
    <section className="max-w-2xl space-y-4">
      <header>
        <h1 className="text-2xl font-semibold">Google Sheets &amp; Gmail</h1>
        <p className="mt-1 text-sm text-slate-600">
          Push post-call statuses to your spreadsheets and send follow-up emails. Two Google
          accounts stay connected at once: the job portal works its own workbook, CV and job
          applications, the martial-arts account does everything else.
        </p>
      </header>

      {oauthResult.connected && (
        <div className="rounded border border-emerald-300 bg-emerald-50 px-3 py-2 text-sm text-emerald-800">
          {connectedLabel
            ? `${connectedLabel} Google account connected.`
            : 'Google account connected.'}
        </div>
      )}
      {oauthResult.error && (
        <div className="rounded border border-rose-300 bg-rose-50 px-3 py-2 text-sm text-rose-800">
          Connection failed: {oauthResult.error}
        </div>
      )}

      <div className="space-y-3 rounded border border-slate-200 bg-white p-4">
        <h2 className="text-sm font-semibold text-slate-700">Connections</h2>
        {status.isLoading ? (
          <p className="text-sm text-slate-400">Checking…</p>
        ) : (
          portals.map((p) => (
            <div
              key={p.portal}
              className="flex flex-wrap items-start justify-between gap-3 border-t border-slate-100 pt-3 first:border-0 first:pt-0"
            >
              <div className="min-w-0">
                <p className="text-sm font-medium text-slate-800">
                  {p.label}
                  {p.connected && p.email ? (
                    <span className="ml-2 font-normal text-emerald-700">
                      <span aria-hidden="true">✓</span> {p.email}
                    </span>
                  ) : (
                    <span className="ml-2 font-normal text-slate-500">Not connected</span>
                  )}
                </p>
                {p.purpose && <p className="text-xs text-slate-500">{p.purpose}</p>}
                {p.configured ? (
                  p.expectedEmail &&
                  !p.connected && (
                    <p className="text-xs text-slate-500">
                      Connect <span className="font-mono">{p.expectedEmail}</span>.
                    </p>
                  )
                ) : (
                  <p className="text-xs text-amber-700">
                    The API is missing {p.missing.join(', ')}, so connecting will fail.
                  </p>
                )}
              </div>
              <span className="flex shrink-0 gap-2">
                <button
                  type="button"
                  onClick={() => connect.mutate(p.portal)}
                  disabled={connect.isPending}
                  className="rounded bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-60"
                >
                  {connect.isPending ? 'Redirecting…' : p.connected ? 'Reconnect' : 'Connect'}
                </button>
                {p.connected && (
                  <button
                    type="button"
                    onClick={() => {
                      if (
                        window.confirm(
                          `Disconnect ${p.label}? Its scheduled follow-up emails are cancelled.`,
                        )
                      ) {
                        disconnect.mutate(p.portal);
                      }
                    }}
                    disabled={disconnect.isPending}
                    className="rounded border border-rose-300 px-3 py-1.5 text-xs font-medium text-rose-700 hover:bg-rose-50 disabled:opacity-60"
                  >
                    {disconnect.isPending ? 'Disconnecting…' : 'Disconnect'}
                  </button>
                )}
              </span>
            </div>
          ))
        )}
        {connect.isError && <p className="text-xs text-rose-700">{connect.error.message}</p>}
        {disconnect.isError && <p className="text-xs text-rose-700">{disconnect.error.message}</p>}
        <p className="text-xs text-slate-500">
          Each account has its own Google Cloud OAuth client, so a reconnect never touches the other
          one. The account a spreadsheet uses follows the spreadsheet itself: the job-portal
          workbook is always written with the job portal&apos;s account.
        </p>
      </div>

      {anyConnected && (
        <div className="space-y-2 rounded border border-slate-200 bg-white p-4">
          <h2 className="text-sm font-semibold text-slate-700">Follow-up emails</h2>
          {followUps.data?.length === 0 && <p className="text-xs text-slate-500">None yet.</p>}
          <ul className="divide-y divide-slate-100">
            {followUps.data?.map((f) => (
              <li
                key={f.id}
                className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs"
              >
                <div className="min-w-0">
                  <p className="truncate font-medium text-slate-800">
                    {f.emailTo ?? (f.contactFormUrl ? 'Contact form' : 'Researching contact')}{' '}
                    <span className="font-normal text-slate-500">
                      ({f.emailTemplate}, email {f.sequenceStep} of 6, {f.sheetTitle} row{' '}
                      {f.rowIndex})
                    </span>
                  </p>
                  <p className="text-slate-500">
                    {EMAIL_STATUS_LABEL[f.emailStatus]}
                    {(f.emailStatus === 'PENDING' || f.emailStatus === 'MANUAL') && f.emailDueAt
                      ? ` ${f.emailStatus === 'MANUAL' ? 'from' : 'for'} ${new Date(f.emailDueAt).toLocaleString()}`
                      : ''}
                    {copied === f.id ? ' · message copied, paste it into the form' : ''}
                    {f.emailStatus === 'SENT' && f.emailSentAt
                      ? ` ${new Date(f.emailSentAt).toLocaleString()}`
                      : ''}
                    {f.emailError && f.emailStatus !== 'SENT' ? ` · ${f.emailError}` : ''}
                  </p>
                </div>
                {f.emailStatus === 'MANUAL' && (
                  <span className="flex gap-1">
                    <button
                      type="button"
                      onClick={() => sendViaForm.mutate(f.id)}
                      disabled={sendViaForm.isPending}
                      className="rounded bg-indigo-600 px-2 py-1 font-medium text-white hover:bg-indigo-700 disabled:opacity-60"
                    >
                      Copy message &amp; open form
                    </button>
                    <button
                      type="button"
                      onClick={() => markSent.mutate(f.id)}
                      disabled={markSent.isPending}
                      className="rounded border border-slate-300 px-2 py-1 text-slate-700 hover:bg-slate-50 disabled:opacity-60"
                    >
                      Mark sent
                    </button>
                  </span>
                )}
                {['PENDING', 'MANUAL', 'WAITING_RESEARCH', 'FORM_PREPARING'].includes(
                  f.emailStatus,
                ) && (
                  <button
                    type="button"
                    onClick={() => cancel.mutate(f.id)}
                    disabled={cancel.isPending}
                    className="rounded border border-slate-300 px-2 py-1 text-slate-700 hover:bg-slate-50 disabled:opacity-60"
                  >
                    Cancel
                  </button>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {anyConnected && <BouncedAddresses />}

      {martialArts?.connected && (
        <div className="space-y-2 rounded border border-slate-200 bg-white p-4">
          <h2 className="text-sm font-semibold text-slate-700">Time zones</h2>
          <p className="text-xs text-slate-600">
            The call time in the cell is the school&apos;s local time, worked out from the address
            in its row: the ZIP code first, then the city, then the state. Daylight saving changes
            are applied automatically. Checking reads every tab of U.S. Conquest, reports how each
            address resolves, and learns city time zones so addresses without a ZIP still come out
            right.
          </p>
          <button
            type="button"
            onClick={() => tzCheck.mutate()}
            disabled={tzCheck.isPending}
            className="rounded border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-60"
          >
            {tzCheck.isPending ? 'Reading U.S. Conquest…' : 'Check against U.S. Conquest'}
          </button>
          {tzCheck.isError && <p className="text-xs text-rose-700">{tzCheck.error.message}</p>}
          {tzCheck.data && (
            <div className="space-y-1 text-xs text-slate-700">
              <p>
                {tzCheck.data.addresses.toLocaleString()} addresses in {tzCheck.data.tabs} tabs: by
                ZIP {tzCheck.data.bySource.zip}, by city {tzCheck.data.bySource.city}, by state{' '}
                {tzCheck.data.bySource.state}, guessed {tzCheck.data.bySource.guess}
                {tzCheck.data.bySource.none > 0 &&
                  `, rows without an address ${tzCheck.data.bySource.none}`}
                . Learned {tzCheck.data.learnedCities.toLocaleString()} cities.
              </p>
              {tzCheck.data.uncertain.length > 0 && (
                <details>
                  <summary className="cursor-pointer text-amber-700">
                    {tzCheck.data.uncertain.length} addresses in split-zone states could only be
                    guessed
                  </summary>
                  <ul className="mt-1 space-y-0.5">
                    {tzCheck.data.uncertain.map((u) => (
                      <li key={`${u.tab}-${u.row}`}>
                        {u.tab} row {u.row}: {u.address} → {u.timeZone}
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </div>
          )}
        </div>
      )}

      <div className="space-y-2 rounded border border-slate-200 bg-white p-4">
        <h2 className="text-sm font-semibold text-slate-700">How it works</h2>
        <ul className="list-inside list-disc space-y-1 text-xs text-slate-600">
          <li>
            On the Dial page, pick the spreadsheet and tab you are calling from. After each call a
            status panel opens.
          </li>
          <li>
            Tap every status that applies and add a custom explanation if you like, then Push. The
            row whose <span className="font-mono">phoneNumber</span> matches the dialled number gets
            a <span className="font-mono">Status</span> cell (the column is created if missing):{' '}
            <em>Voicemail, Not interested, from: 6672206726, time: 9:45am</em>. Pushing again
            overwrites it.
          </li>
          <li>
            Picking a tab on the Dial page starts the email finder on your PC: it researches every
            row without an email (the school&apos;s website, search results, public Facebook and
            Instagram snippets, martial-arts directories and federations) and fills the email,
            emailType, emailSource, decisionMaker and contactForm columns.
          </li>
          <li>
            Follow-up emails go to the address in the row&apos;s email column, 48 hours after the
            call, using the template of the first status you picked that sends email. Booked a demo
            cancels it; Not available and Handles calls himself don&apos;t send email on their own.
            A school already emailed in the last 30 days isn&apos;t emailed again. Schools with only
            a contact form receive the same subject and body through that form after research is
            complete. Forms requiring sign-in, human verification, or unknown required answers
            appear here for review. Uncertain submissions are never repeated automatically.
          </li>
        </ul>
        <p className="text-xs text-slate-500">
          Templates: <span className="font-mono">apps/api/templates/cold-email/</span>{' '}
          {Object.values(TAG_EMAIL_TEMPLATE).join(', ')}. Placeholders:{' '}
          <span className="font-mono">
            {
              '{{schoolName}} {{customNote}} {{callerNumber}} {{phoneNumber}} {{callDay}} {{localTime}}'
            }
          </span>
          .
        </p>
      </div>
    </section>
  );
}

/**
 * Addresses that hard-bounced (read from Gmail's delivery-failure notices every
 * half hour). Follow-up and Meta-ad emails leave them out, and the email finder
 * never writes them back into a sheet. "Allow again" removes one from the list.
 */
function BouncedAddresses() {
  const queryClient = useQueryClient();
  const bounces = useQuery({
    queryKey: ['sheets', 'bounces'],
    queryFn: () => api.bounces.list(),
    refetchInterval: 5 * 60_000,
    retry: false,
  });
  const allow = useMutation({
    mutationFn: (address: string) => api.bounces.allow(address),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['sheets', 'bounces'] }),
  });
  if (bounces.isError) return null;
  const data = bounces.data;
  return (
    <div className="space-y-2 rounded border border-slate-200 bg-white p-4">
      <h2 className="text-sm font-semibold text-slate-700">Bounced addresses</h2>
      <p className="text-xs text-slate-500">
        Read from Gmail&apos;s delivery-failure notices every half hour. Follow-up emails skip these
        addresses; a school whose every address bounced stops its sequence.
      </p>
      {data?.total === 0 && <p className="text-xs text-slate-500">None.</p>}
      {!!data?.total && (
        <ul className="divide-y divide-slate-100">
          {data.recent.map((b) => (
            <li
              key={b.address}
              className="flex flex-wrap items-center justify-between gap-2 py-1.5 text-xs"
            >
              <div className="min-w-0">
                <p className="truncate font-mono text-slate-800">{b.address}</p>
                <p className="truncate text-slate-500" title={b.reason ?? undefined}>
                  {new Date(b.bouncedAt).toLocaleDateString()}
                  {b.statusCode ? ` · ${b.statusCode}` : ''}
                  {b.reason ? ` · ${b.reason}` : ''}
                </p>
              </div>
              <button
                type="button"
                onClick={() => allow.mutate(b.address)}
                disabled={allow.isPending}
                className="rounded border border-slate-300 px-2 py-1 text-slate-700 hover:bg-slate-50 disabled:opacity-60"
              >
                Allow again
              </button>
            </li>
          ))}
        </ul>
      )}
      {!!data && data.total > data.recent.length && (
        <p className="text-xs text-slate-500">
          Showing the newest {data.recent.length} of {data.total.toLocaleString()}.
        </p>
      )}
    </div>
  );
}
