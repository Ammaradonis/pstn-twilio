import type { SoftphoneDiagnosticState } from '@pstn-twilio/shared';
import { useQuery } from '@tanstack/react-query';

import { softphoneApi } from '../lib/softphone-api';

/**
 * Connection diagnostics.
 *
 * The page is built around one distinction the requirements insist on: a working web
 * server does not mean calling works. So it leads with `callingOperational` and
 * `inboundOperational`, and then lists each check that gates them. A `not-configured`
 * check is shown as a gap, never as a green tick.
 */
export function DiagnosticsPage() {
  const diagnostics = useQuery({
    queryKey: ['softphone', 'diagnostics'],
    queryFn: () => softphoneApi.diagnostics(),
    refetchInterval: 30_000,
  });
  const providers = useQuery({
    queryKey: ['softphone', 'provider-status'],
    queryFn: () => softphoneApi.providerStatus(),
    refetchInterval: 30_000,
  });

  return (
    <div className="space-y-6">
      <header>
        <h1 className="text-xl font-semibold text-slate-900">Connection diagnostics</h1>
        <p className="mt-1 text-sm text-slate-600">
          Liveness, readiness and carrier connectivity are reported separately. A reachable API does
          not mean a call would connect.
        </p>
      </header>

      {diagnostics.isError && (
        <p className="rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-800">
          Could not load diagnostics: {(diagnostics.error as Error).message}
        </p>
      )}

      {diagnostics.data && (
        <>
          <section className="grid gap-3 sm:grid-cols-2">
            <Summary
              title="Outbound calling"
              operational={diagnostics.data.callingOperational}
              detail={
                diagnostics.data.callingOperational
                  ? 'Every check that gates a call is healthy.'
                  : 'At least one check that gates a call is not healthy. See below.'
              }
            />
            <Summary
              title="Inbound calling"
              operational={diagnostics.data.inboundOperational}
              detail={
                diagnostics.data.inboundOperational
                  ? 'A registered device would ring.'
                  : 'Inbound is not fully operational. See below.'
              }
            />
          </section>

          <section className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
            <table className="min-w-full divide-y divide-slate-200 text-sm">
              <thead className="bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
                <tr>
                  <th className="px-4 py-2 font-medium">Check</th>
                  <th className="px-4 py-2 font-medium">State</th>
                  <th className="px-4 py-2 font-medium">Detail</th>
                  <th className="px-4 py-2 font-medium">Gates</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {diagnostics.data.checks.map((check) => (
                  <tr key={check.id}>
                    <td className="px-4 py-2 font-medium text-slate-900">{check.label}</td>
                    <td className="px-4 py-2">
                      <StateBadge state={check.state} />
                    </td>
                    <td className="px-4 py-2 text-slate-600">{check.detail}</td>
                    <td className="px-4 py-2 text-xs uppercase tracking-wide text-slate-500">
                      {check.gates}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>

          <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
            <h2 className="text-sm font-semibold text-slate-900">Configuration</h2>
            <p className="mt-1 text-xs text-slate-500">
              Presence and shape only. No secret, hostname or environment value is returned.
            </p>
            <table className="mt-3 min-w-full text-sm">
              <tbody className="divide-y divide-slate-100">
                {diagnostics.data.config.map((entry) => (
                  <tr key={entry.name}>
                    <td className="py-2 pr-4 font-mono text-xs text-slate-700">{entry.name}</td>
                    <td className="py-2 pr-4">
                      <span className={entry.configured ? 'text-emerald-700' : 'text-slate-500'}>
                        {entry.configured ? 'set' : 'unset'}
                      </span>
                    </td>
                    <td className="py-2 text-slate-600">
                      {entry.shape}
                      {entry.note && (
                        <span className="mt-0.5 block text-xs text-slate-500">{entry.note}</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        </>
      )}

      {providers.data && (
        <section className="grid gap-4 lg:grid-cols-3">
          <ProviderCard
            title="Media server"
            subtitle={`${providers.data.mediaServer.provider}${providers.data.mediaServer.version ? ` ${providers.data.mediaServer.version}` : ''}`}
            ok={providers.data.mediaServer.reachable}
            lines={[
              `Gateway state: ${providers.data.mediaServer.gatewayState ?? 'unknown'}`,
              `Registered devices: ${providers.data.mediaServer.registrations ?? 'unknown'}`,
              `Active calls: ${providers.data.mediaServer.activeCalls ?? 'unknown'}`,
              providers.data.mediaServer.detail,
            ]}
          />
          <ProviderCard
            title="Carrier"
            subtitle={providers.data.carrier.provider}
            ok={providers.data.carrier.reachable}
            lines={[
              `Destinations: ${providers.data.carrier.destinations}`,
              `Codecs: ${providers.data.carrier.codecs.join(', ')}`,
              `Transport: ${providers.data.carrier.signallingTransport}`,
              `STIR/SHAKEN: ${providers.data.carrier.stirShaken}`,
              providers.data.carrier.detail,
            ]}
          />
          <ProviderCard
            title="TURN"
            subtitle={providers.data.turn.configured ? 'configured' : 'not configured'}
            ok={providers.data.turn.configured}
            lines={[...providers.data.turn.urls, providers.data.turn.detail]}
          />
        </section>
      )}

      <section className="rounded-xl border border-rose-300 bg-rose-50 p-5">
        <h2 className="text-sm font-semibold text-rose-900">Emergency calling</h2>
        <p className="mt-1 text-sm text-rose-800">{providers.data?.emergency.detail}</p>
      </section>
    </div>
  );
}

function Summary({
  title,
  operational,
  detail,
}: {
  title: string;
  operational: boolean;
  detail: string;
}) {
  return (
    <div
      className={`rounded-xl border p-4 ${operational ? 'border-emerald-300 bg-emerald-50' : 'border-amber-300 bg-amber-50'}`}
    >
      <p className="text-sm font-semibold text-slate-900">{title}</p>
      <p
        className={`mt-1 text-lg font-bold ${operational ? 'text-emerald-800' : 'text-amber-900'}`}
      >
        {operational ? 'Operational' : 'Not operational'}
      </p>
      <p className="mt-1 text-xs text-slate-700">{detail}</p>
    </div>
  );
}

function StateBadge({ state }: { state: SoftphoneDiagnosticState }) {
  const tone =
    state === 'ok'
      ? 'bg-emerald-50 text-emerald-800 ring-emerald-200'
      : state === 'degraded'
        ? 'bg-amber-50 text-amber-800 ring-amber-200'
        : state === 'down'
          ? 'bg-rose-50 text-rose-800 ring-rose-200'
          : 'bg-slate-100 text-slate-700 ring-slate-300';
  return (
    <span
      className={`inline-flex rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset ${tone}`}
    >
      {state}
    </span>
  );
}

function ProviderCard({
  title,
  subtitle,
  ok,
  lines,
}: {
  title: string;
  subtitle: string;
  ok: boolean;
  lines: Array<string | null | undefined>;
}) {
  return (
    <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-semibold text-slate-900">{title}</h2>
        <span
          className={`h-2 w-2 rounded-full ${ok ? 'bg-emerald-500' : 'bg-amber-500'}`}
          aria-label={ok ? 'reachable' : 'not reachable'}
        />
      </div>
      <p className="text-xs text-slate-500">{subtitle}</p>
      <ul className="mt-2 space-y-1 text-xs text-slate-600">
        {lines.filter(Boolean).map((line, index) => (
          <li key={index}>{line}</li>
        ))}
      </ul>
    </div>
  );
}
