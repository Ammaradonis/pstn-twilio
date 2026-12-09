import type { PstnProvider } from '@pstn-twilio/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';

import {
  PstnBadge,
  PstnButton,
  PstnCard,
  PstnEmpty,
  PstnError,
  PstnPageHeader,
  formatE164,
  formatWhen,
  providerLabel,
} from '../components/pstn-ui';
import { pstnApi } from '../lib/pstn-api';

/**
 * The number inventory.
 *
 * A sync is the only thing that writes here, and it is an explicit button: nothing
 * in this page purchases, releases or re-routes a number. Capabilities come from the
 * carrier's own answer, so a number that cannot send SMS says so rather than showing
 * a composer that will always fail.
 */

export function PstnNumbersPage({ provider }: { provider: PstnProvider }) {
  const api = useMemo(() => pstnApi(provider), [provider]);
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [syncResult, setSyncResult] = useState<string | null>(null);

  const numbers = useQuery({
    queryKey: ['pstn', provider, 'numbers'],
    queryFn: () => api.numbers(),
  });

  const sync = useMutation({
    mutationFn: () => api.syncNumbers(),
    onSuccess: (result) => {
      setSyncResult(
        result.skipped
          ? `Sync skipped: ${result.reason ?? 'the provider did not answer'}`
          : `Discovered ${result.discovered}: ${result.created} new, ${result.updated} updated${
              result.missingAtProvider > 0
                ? `, ${result.missingAtProvider} stored number(s) no longer reported by the carrier (kept)`
                : ''
            }.`,
      );
      void queryClient.invalidateQueries({ queryKey: ['pstn', provider] });
    },
    onError: (error) => setSyncResult(error instanceof Error ? error.message : 'Sync failed.'),
  });

  return (
    <section className="space-y-4">
      <PstnPageHeader
        title="Numbers"
        provider={provider}
        subtitle="Read from the carrier account. Nothing is purchased or re-routed here."
        actions={
          <PstnButton tone="primary" onClick={() => sync.mutate()} disabled={sync.isPending}>
            {sync.isPending ? 'Syncing…' : 'Sync numbers'}
          </PstnButton>
        }
      />

      {syncResult ? (
        <p
          role="status"
          className="rounded border border-slate-200 bg-white p-3 text-sm text-slate-700"
        >
          {syncResult}
        </p>
      ) : null}

      {numbers.isError ? <PstnError>Could not load numbers.</PstnError> : null}

      {numbers.data && numbers.data.length === 0 ? (
        <PstnEmpty>
          No {providerLabel(provider)} numbers are stored yet. Run a sync. If the sync reports that
          the account has no numbers, a number has to be added in the carrier portal first — this
          application never buys one.
        </PstnEmpty>
      ) : null}

      {numbers.data && numbers.data.length > 0 ? (
        <div className="overflow-x-auto rounded border border-slate-200 bg-white">
          <table className="min-w-full text-sm">
            <thead className="bg-slate-50 text-xs uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-3 py-2 text-left">Number</th>
                <th className="px-3 py-2 text-left">Voice</th>
                <th className="px-3 py-2 text-left">SMS</th>
                <th className="px-3 py-2 text-left">Inbound</th>
                <th className="px-3 py-2 text-left">Outbound</th>
                <th className="px-3 py-2 text-left">Last sync</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {numbers.data.map((number) => (
                <tr key={number.id} className="hover:bg-slate-50">
                  <td className="px-3 py-2">
                    <button
                      type="button"
                      className="font-mono font-medium text-slate-900 hover:underline"
                      onClick={() => navigate(number.id)}
                    >
                      {formatE164(number.e164)}
                    </button>
                  </td>
                  <td className="px-3 py-2">{number.voice ? '✓' : '—'}</td>
                  <td className="px-3 py-2">{number.sms ? '✓' : '—'}</td>
                  <td className="px-3 py-2">{number.inboundEnabled ? '✓' : '—'}</td>
                  <td className="px-3 py-2">{number.outboundEnabled ? '✓' : '—'}</td>
                  <td className="px-3 py-2 text-xs text-slate-500">
                    {formatWhen(number.lastSyncedAt)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </section>
  );
}

export function PstnNumberDetailPage({ provider }: { provider: PstnProvider }) {
  const api = useMemo(() => pstnApi(provider), [provider]);
  const { numberId } = useParams<{ numberId: string }>();
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const number = useQuery({
    queryKey: ['pstn', provider, 'number', numberId],
    queryFn: () => api.number(numberId!),
    enabled: Boolean(numberId),
  });

  const update = useMutation({
    mutationFn: (patch: { inboundEnabled?: boolean; outboundEnabled?: boolean }) =>
      api.updateNumber(numberId!, patch),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['pstn', provider, 'number', numberId] });
    },
  });

  if (!numberId) return <PstnError>No number selected.</PstnError>;
  if (number.isError) return <PstnError>Could not load that number.</PstnError>;
  if (!number.data) return <p className="text-sm text-slate-500">Loading…</p>;

  const row = number.data;

  return (
    <section className="space-y-4">
      <PstnPageHeader
        title={formatE164(row.e164)}
        provider={provider}
        subtitle={row.friendlyName ?? 'No friendly name reported'}
        actions={
          <>
            <PstnButton tone="success" onClick={() => navigate(`../dial?number=${row.id}`)}>
              Dial from this number
            </PstnButton>
            <PstnButton onClick={() => navigate('..')}>Back</PstnButton>
          </>
        }
      />

      <PstnCard title="Capabilities">
        <dl className="grid gap-2 text-sm sm:grid-cols-2">
          <Row label="Voice">
            <PstnBadge tone={row.voice ? 'ok' : 'bad'}>{row.voice ? 'yes' : 'no'}</PstnBadge>
          </Row>
          <Row label="SMS">
            <PstnBadge tone={row.sms ? 'ok' : 'warn'}>
              {row.sms ? 'yes' : 'not provisioned'}
            </PstnBadge>
          </Row>
          <Row label="MMS">
            <PstnBadge tone={row.mms ? 'ok' : 'neutral'}>{row.mms ? 'yes' : 'no'}</PstnBadge>
          </Row>
          <Row label="Active">
            <PstnBadge tone={row.active ? 'ok' : 'bad'}>{row.active ? 'yes' : 'no'}</PstnBadge>
          </Row>
          <Row label="Carrier number id">
            <span className="font-mono text-xs">{row.providerNumberId ?? '—'}</span>
          </Row>
          <Row label="Carrier routing">
            <span className="font-mono text-xs">{row.providerRouting ?? 'not reported'}</span>
          </Row>
          <Row label="Last sync">{formatWhen(row.lastSyncedAt)}</Row>
        </dl>
      </PstnCard>

      <PstnCard title="Routing switches">
        <div className="space-y-2 text-sm">
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={row.inboundEnabled}
              onChange={(event) => update.mutate({ inboundEnabled: event.target.checked })}
              className="rounded border-slate-300"
            />
            <span>
              Ring a browser when this number is dialled. Turning this off makes an inbound call to
              it refuse instead of ringing.
            </span>
          </label>
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={row.outboundEnabled}
              onChange={(event) => update.mutate({ outboundEnabled: event.target.checked })}
              className="rounded border-slate-300"
            />
            <span>Allow this number to be used as the caller ID for an outbound call.</span>
          </label>
        </div>
        <p className="mt-2 text-xs text-slate-500">
          These switches are this application&apos;s own. They do not change routing at the carrier,
          and they never cause a call to fall back to another carrier.
        </p>
      </PstnCard>
    </section>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center gap-2">
      <dt className="w-40 shrink-0 text-xs uppercase tracking-wide text-slate-500">{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}
