import type { SignalwireCheckState } from '@pstn-twilio/shared';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';

import { SwButton, SwCard, SwCheckBadge, SwError, SwPageHeader } from '../components/sw-ui';
import { isSwCallLive, swPhone, useSwPhone } from '../hooks/use-sw-phone';
import {
  SIGNALWIRE_API_BASE,
  signalwireApiBlockedByCsp,
  signalwireErrorText,
  swApi,
} from '../lib/sw-api';

interface ClientCheck {
  name: string;
  state: SignalwireCheckState;
  detail: string;
}

/**
 * Every row is the result of something that actually ran: a request, a permission
 * query, a REGISTER, an echo call. A row that has not run says "Unknown", never green.
 */
export function SwDiagnosticsPage() {
  const phase = useSwPhone((state) => state.phase);
  const link = useSwPhone((state) => state.link);
  const linkDetail = useSwPhone((state) => state.linkDetail);
  const error = useSwPhone((state) => state.error);
  const call = useSwPhone((state) => state.call);
  const log = useSwPhone((state) => state.log);
  const credentialExpiresAt = useSwPhone((state) => state.credentialExpiresAt);
  const [mic, setMic] = useState<ClientCheck>({
    name: 'Microphone',
    state: 'unknown',
    detail: 'Not tested yet.',
  });

  const health = useQuery({ queryKey: ['signalwire', 'health'], queryFn: swApi.health, retry: 0 });
  const server = useQuery({
    queryKey: ['signalwire', 'diagnostics'],
    queryFn: swApi.diagnostics,
    retry: 0,
    enabled: health.isSuccess,
  });

  const client: ClientCheck[] = [
    {
      name: 'SignalWire API',
      state: health.isSuccess ? 'pass' : health.isError ? 'fail' : 'unknown',
      detail: health.isSuccess
        ? `Reached ${new URL(SIGNALWIRE_API_BASE, window.location.href).host}; platform ${health.data.enabled ? 'enabled' : 'switched off'}; database ${health.data.database}.`
        : health.isError
          ? signalwireErrorText(health.error)
          : 'Checking…',
    },
    {
      name: 'Content-Security-Policy',
      state: signalwireApiBlockedByCsp() ? 'fail' : health.isSuccess ? 'pass' : 'unknown',
      detail: signalwireApiBlockedByCsp()
        ? 'The site’s CSP blocked the SignalWire API. Its host must be added to connect-src (together with the DNS change).'
        : health.isSuccess
          ? 'The browser was allowed to call the SignalWire API.'
          : 'Not known until the API answers.',
    },
    {
      name: 'Secure context and WebRTC',
      state: window.isSecureContext && typeof RTCPeerConnection !== 'undefined' ? 'pass' : 'fail',
      detail: window.isSecureContext
        ? typeof RTCPeerConnection !== 'undefined'
          ? 'HTTPS page with WebRTC support.'
          : 'This browser has no WebRTC.'
        : 'Calling needs an HTTPS page.',
    },
    mic,
    {
      name: 'Registration with the SignalWire call server',
      state:
        link === 'registered'
          ? 'pass'
          : link === 'registration-failed' || link === 'disconnected'
            ? 'fail'
            : 'unknown',
      detail:
        link === 'registered'
          ? `REGISTER answered 200 OK. Credential valid until ${credentialExpiresAt ? new Date(credentialExpiresAt).toLocaleTimeString() : '—'}.`
          : phase === 'blocked'
            ? 'Not attempted: the platform is not configured for registration yet.'
            : `${link}${linkDetail ? ` — ${linkDetail}` : ''}${error ? ` — ${error}` : ''}`,
    },
  ];

  const testMicrophone = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      const label = stream.getAudioTracks()[0]?.label || 'default microphone';
      stream.getTracks().forEach((track) => track.stop());
      setMic({
        name: 'Microphone',
        state: 'pass',
        detail: `Permission granted; captured from ${label}.`,
      });
    } catch (err) {
      setMic({
        name: 'Microphone',
        state: 'fail',
        detail: err instanceof Error ? `${err.name}: ${err.message}` : 'Microphone unavailable.',
      });
    }
  };

  const echoLive = call.kind === 'echo' && isSwCallLive(call.state);

  return (
    <div className="space-y-4">
      <SwPageHeader title="Diagnostics">
        Live checks of the SignalWire path, from this browser to the carrier.
      </SwPageHeader>

      <SwCard
        title="This browser"
        actions={<SwButton onClick={() => void testMicrophone()}>Test microphone</SwButton>}
      >
        <CheckList checks={client} />
      </SwCard>

      <SwCard
        title="Echo test"
        actions={
          <SwButton
            tone="primary"
            onClick={() => void swPhone.echoTest()}
            disabled={link !== 'registered' || isSwCallLive(call.state)}
          >
            {echoLive ? 'Running…' : 'Run echo test'}
          </SwButton>
        }
      >
        <p className="text-sm text-slate-700">
          Calls the SignalWire call server itself, which plays your voice back. It proves
          registration, ICE, DTLS-SRTP and audio in both directions without the carrier and at no
          carrier cost. It does not prove that SignalWire accepts calls; only a real PSTN call does.
          Run this before any PSTN call.
        </p>
        {call.kind === 'echo' && call.state !== 'none' && (
          <p className="mt-2 text-sm font-medium text-slate-900">
            {call.state === 'active'
              ? 'Answered. Speak: you should hear yourself about half a second later.'
              : call.state === 'failed'
                ? `Failed: ${call.notice ?? 'see the log below'}`
                : call.state === 'ended'
                  ? 'Ended.'
                  : 'Connecting…'}
          </p>
        )}
      </SwCard>

      <SwCard title="Server side">
        {server.isError && <SwError>{signalwireErrorText(server.error)}</SwError>}
        {!health.isSuccess && (
          <p className="text-sm text-slate-500">Available once the SignalWire API answers.</p>
        )}
        {server.data && (
          <div className="space-y-4">
            <CheckList
              checks={server.data.checks.map((c) => ({
                name: c.name,
                state: c.state,
                detail: c.detail,
              }))}
            />
            <div>
              <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-slate-500">
                Observed components
              </h3>
              {server.data.components.length === 0 ? (
                <p className="text-sm text-slate-500">
                  Nothing observed yet: the call server has not contacted the API.
                </p>
              ) : (
                <CheckList
                  checks={server.data.components.map((c) => ({
                    name: c.component,
                    state: c.state,
                    detail: `${c.detail ?? ''}${c.observedAt ? ` (${new Date(c.observedAt).toLocaleString()})` : ''}`,
                  }))}
                />
              )}
            </div>
            <div>
              <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-slate-500">
                Configuration (names and shapes only)
              </h3>
              <ul className="grid gap-1 text-xs text-slate-600 sm:grid-cols-2">
                {server.data.config.map((entry) => (
                  <li key={entry.name}>
                    <span className="font-mono">{entry.name}</span>: {entry.shape}
                  </li>
                ))}
              </ul>
            </div>
          </div>
        )}
      </SwCard>

      <SwCard title="Runtime log">
        <pre className="max-h-64 overflow-auto whitespace-pre-wrap rounded-md bg-slate-950 p-3 text-xs text-slate-100">
          {log.length ? log.join('\n') : 'Nothing yet.'}
        </pre>
      </SwCard>
    </div>
  );
}

function CheckList({ checks }: { checks: ClientCheck[] }) {
  return (
    <ul className="divide-y divide-slate-100">
      {checks.map((check) => (
        <li
          key={check.name}
          className="grid gap-1 py-2 sm:grid-cols-[14rem_7rem_1fr] sm:items-start"
        >
          <span className="text-sm font-medium text-slate-900">{check.name}</span>
          <SwCheckBadge state={check.state} />
          <span className="text-sm text-slate-600">{check.detail}</span>
        </li>
      ))}
    </ul>
  );
}
