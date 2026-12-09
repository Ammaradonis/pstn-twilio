import type { PstnProvider } from '@pstn-twilio/shared';
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';

import {
  PstnBadge,
  PstnCard,
  PstnEmpty,
  PstnError,
  PstnHealthSummary,
  PstnNotice,
  PstnPageHeader,
  formatE164,
  formatWhen,
  providerLabel,
} from '../components/pstn-ui';
import { pstnApi } from '../lib/pstn-api';

/**
 * Dashboard and diagnostics.
 *
 * Both are read-only surfaces. The dashboard answers "can I make a call right now
 * and what happened recently"; diagnostics answers "why not", down to which
 * environment variable is missing — without ever printing a value.
 */

export function PstnDashboardPage({
  provider,
  onOpenNumber,
}: {
  provider: PstnProvider;
  onOpenNumber: (numberId: string) => void;
}) {
  const api = useMemo(() => pstnApi(provider), [provider]);
  const query = useQuery({
    queryKey: ['pstn', provider, 'bootstrap'],
    queryFn: () => api.bootstrap(),
    refetchInterval: 30_000,
  });

  if (query.isError) {
    return <PstnError>Could not load the {providerLabel(provider)} dashboard.</PstnError>;
  }
  if (!query.data) return <p className="text-sm text-slate-500">Loading…</p>;

  const { numbers, recentCalls, unreadMessages, health } = query.data;
  const voiceNumbers = numbers.filter((number) => number.voice && number.active);

  return (
    <section className="space-y-4">
      <PstnPageHeader
        title="Dashboard"
        provider={provider}
        subtitle={`${numbers.length} number(s) · ${unreadMessages} unread message(s)`}
      />

      <PstnCard title="Is calling ready?">
        <PstnHealthSummary health={health} />
        {voiceNumbers.length === 0 ? (
          <p className="mt-3 rounded border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
            No voice-capable number is stored yet, so the dialer has no caller ID to present. Open
            Numbers and run a sync once the carrier account has a number assigned to it.
          </p>
        ) : null}
      </PstnCard>

      <PstnCard title="Numbers">
        {numbers.length === 0 ? (
          <PstnEmpty>
            No {providerLabel(provider)} numbers are stored. Run a sync from the Numbers page.
          </PstnEmpty>
        ) : (
          <ul className="divide-y divide-slate-100">
            {numbers.map((number) => (
              <li key={number.id} className="flex flex-wrap items-center gap-2 py-2">
                <button
                  type="button"
                  onClick={() => onOpenNumber(number.id)}
                  className="font-mono text-sm font-medium text-slate-900 hover:underline"
                >
                  {formatE164(number.e164)}
                </button>
                <PstnBadge tone={number.voice ? 'ok' : 'neutral'}>
                  {number.voice ? 'voice' : 'no voice'}
                </PstnBadge>
                <PstnBadge tone={number.sms ? 'ok' : 'neutral'}>
                  {number.sms ? 'sms' : 'no sms'}
                </PstnBadge>
                {!number.active ? <PstnBadge tone="bad">inactive</PstnBadge> : null}
                {!number.inboundEnabled ? <PstnBadge tone="warn">inbound off</PstnBadge> : null}
                <span className="ml-auto text-xs text-slate-500">
                  {number.lastSyncedAt
                    ? `synced ${formatWhen(number.lastSyncedAt)}`
                    : 'never synced'}
                </span>
              </li>
            ))}
          </ul>
        )}
      </PstnCard>

      <PstnCard title="Recent calls">
        {recentCalls.length === 0 ? (
          <PstnEmpty>No calls yet.</PstnEmpty>
        ) : (
          <ul className="divide-y divide-slate-100 text-sm">
            {recentCalls.map((call) => (
              <li key={call.id} className="flex flex-wrap items-center gap-2 py-2">
                <PstnBadge tone={call.direction === 'INBOUND' ? 'neutral' : 'ok'}>
                  {call.direction.toLowerCase()}
                </PstnBadge>
                <span className="font-mono text-slate-900">
                  {formatE164(call.direction === 'INBOUND' ? call.fromE164 : call.toE164)}
                </span>
                <span className="text-xs text-slate-600">{call.status.toLowerCase()}</span>
                <span className="ml-auto text-xs text-slate-500">{formatWhen(call.startedAt)}</span>
              </li>
            ))}
          </ul>
        )}
      </PstnCard>
    </section>
  );
}

export function PstnDiagnosticsPage({ provider }: { provider: PstnProvider }) {
  const api = useMemo(() => pstnApi(provider), [provider]);
  const query = useQuery({
    queryKey: ['pstn', provider, 'diagnostics'],
    queryFn: () => api.diagnostics(),
    refetchInterval: 60_000,
  });

  if (query.isError) {
    return <PstnError>Could not read diagnostics.</PstnError>;
  }
  if (!query.data) return <p className="text-sm text-slate-500">Loading…</p>;

  const { health, config, webhookEvents, devices } = query.data;

  return (
    <section className="space-y-4">
      <PstnPageHeader
        title="Diagnostics"
        provider={provider}
        subtitle={`${devices} device(s) enrolled`}
        actions={
          <button
            type="button"
            onClick={() => void query.refetch()}
            className="rounded border border-slate-300 px-3 py-1.5 text-sm font-medium hover:bg-slate-50"
          >
            Re-check
          </button>
        }
      />

      <PstnCard title="Live checks">
        <PstnHealthSummary health={health} />
        <p className="mt-3 text-xs text-slate-500">
          A successful API authentication is not proof that a PSTN call completes. Place one test
          call and confirm two-way audio.
        </p>
      </PstnCard>

      <PstnCard title="Configuration (presence only)">
        <table className="min-w-full text-sm">
          <thead className="text-left text-xs uppercase tracking-wide text-slate-500">
            <tr>
              <th className="py-1">Variable</th>
              <th className="py-1">State</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {config.map((entry) => (
              <tr key={entry.name}>
                <td className="py-1 font-mono text-xs">{entry.name}</td>
                <td className="py-1">
                  <PstnBadge tone={entry.configured ? 'ok' : 'warn'}>
                    {entry.configured ? 'configured' : 'missing'}
                  </PstnBadge>
                  <span className="ml-2 text-xs text-slate-600">{entry.shape}</span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="mt-2 text-xs text-slate-500">
          Values are never shown here, only presence and shape.
        </p>
        <p className="mt-1 text-xs text-slate-500">
          This table covers the API&apos;s own environment. The trunk&apos;s SIP username, password
          and POP live on the FreeSWITCH host and are not readable from here — their real state is
          the gateway check above.
        </p>
      </PstnCard>

      <PstnCard title="Recent webhooks">
        {webhookEvents.length === 0 ? (
          <PstnNotice>No inbound webhook has been received.</PstnNotice>
        ) : (
          <ul className="divide-y divide-slate-100 text-sm">
            {webhookEvents.map((event) => (
              <li key={event.id} className="flex flex-wrap items-center gap-2 py-1.5">
                <PstnBadge tone={event.signatureValid ? 'ok' : 'bad'}>
                  {event.signatureValid ? 'verified' : 'unverified'}
                </PstnBadge>
                <span className="font-mono text-xs">{event.eventType}</span>
                <span className="text-xs text-slate-500">{formatWhen(event.createdAt)}</span>
                {event.error ? <span className="text-xs text-rose-700">{event.error}</span> : null}
              </li>
            ))}
          </ul>
        )}
      </PstnCard>
    </section>
  );
}
