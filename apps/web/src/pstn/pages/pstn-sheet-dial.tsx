import { normalizePstnDestination, type PstnProvider } from '@pstn-twilio/shared';
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';

import { DialLineSelect } from '../../components/dial-line-select';
import { DialWorkspace, type DialPhone, type DialProvider } from '../../components/dial-workspace';
import { historyFromCalls, toDialStatus } from '../../lib/dial-history';
import {
  browserSupportsWebRtc,
  isLiveConnection,
  toDialConnectionState,
  useMicPermission,
  usePersistedLine,
} from '../../lib/sip-dial-phone';
import { providerLabel } from '../components/pstn-ui';
import {
  getPstnCall,
  usePstnDevice,
  type PstnCallState,
  type PstnLinkState,
} from '../hooks/use-pstn-device';
import { pstnApi } from '../lib/pstn-api';

const ENDED: PstnCallState[] = ['ending', 'ended', 'failed'];
const FAILED_LINKS: PstnLinkState[] = [
  'auth-failed',
  'network-unavailable',
  'media-unavailable',
  'failed',
];

function progressOf(state: PstnCallState) {
  if (state === 'none') return 'none' as const;
  if (state === 'ringing') return 'ringing' as const;
  if (state === 'answered' || state === 'held') return 'connected' as const;
  if (ENDED.includes(state)) return 'ended' as const;
  return 'setting-up' as const;
}

/**
 * The VoIP.ms / Telnyx Dial page: the shared Dial workspace (the Twilio page's layout,
 * sheet dialer, sheet target and enrichment tools) over that carrier's softphone. The
 * device comes from the portal shell, which owns the SIP stack for the whole portal.
 */
export function PstnSheetDialPage({
  provider,
  device,
}: {
  provider: PstnProvider;
  device: ReturnType<typeof usePstnDevice>;
}) {
  const api = useMemo(() => pstnApi(provider), [provider]);
  const label = providerLabel(provider);
  const key = provider === 'VOIPMS' ? 'voipms' : 'telnyx';
  const { numberId } = useParams<{ numberId: string }>();
  const [params] = useSearchParams();
  const mic = useMicPermission();

  const numbers = useQuery({
    queryKey: ['pstn', provider, 'numbers'],
    queryFn: () => api.numbers(),
  });
  const voiceNumbers = useMemo(
    () => (numbers.data ?? []).filter((n) => n.voice && n.active && n.outboundEnabled),
    [numbers.data],
  );
  const [lineId, setLineId] = usePersistedLine(`pstn-${key}.line`);
  const wanted = numberId ?? params.get('number') ?? lineId;
  const line = voiceNumbers.find((n) => n.id === wanted) ?? voiceNumbers[0];

  const history = useMemo(
    () =>
      historyFromCalls([provider, 'calls', line?.id ?? null], async () => {
        const page = await api.calls({ direction: 'OUTBOUND', limit: 100 });
        return page.items
          .filter((c) => !line || c.fromE164 === line.e164)
          .map((c) => ({
            id: c.id,
            destinationE164: c.toE164,
            createdAt: c.startedAt ?? c.answeredAt ?? new Date(0).toISOString(),
            startedAt: c.startedAt,
            answeredAt: c.answeredAt,
            durationSeconds: c.durationSeconds,
            status: toDialStatus(c.status),
          }));
      }),
    [api, provider, line],
  );

  const call = device.call;
  const connectionState = toDialConnectionState(progressOf(call.state), call.direction);
  const registered = device.linkState === 'registered';

  const voice: DialPhone = {
    browserSupported: browserSupportsWebRtc(),
    registered,
    reconnecting: device.linkState === 'reconnecting',
    ready: registered && Boolean(line),
    recoveryFailed: FAILED_LINKS.includes(device.linkState),
    micPermission: mic.state,
    requestMicPermission: mic.request,
    active: isLiveConnection(connectionState),
    canSendDigits: connectionState === 'open',
    connectionState,
    isMuted: call.isMuted,
    error: device.error,
    callNotice: call.state === 'none' ? null : call.notice,
    toggleMute: device.toggleMute,
    hangup: device.hangup,
    sendDigits: device.sendDtmf,
    makeCall: async (lineIdToUse, destination, options) => {
      await device.dial({
        numberId: lineIdToUse,
        destination,
        recordCall: options?.recordCall,
      });
      const now = getPstnCall(provider);
      return now.state !== 'none' && !ENDED.includes(now.state) ? { callId: now.callId } : null;
    },
  };

  const dialProvider: DialProvider = {
    key,
    name: label,
    storagePrefix: `pstn-${key}`,
    heading: `Dial · ${label}`,
    description: `Place a PSTN call from your selected ${label} number. Caller ID is locked to this number and cannot be spoofed.`,
    serverRecording: {
      hint: 'Recorded on the call server when recording is switched on for this account.',
    },
    checkDestination: (destination) => {
      const verdict = normalizePstnDestination(destination);
      return verdict.allowed ? null : verdict.message;
    },
    history,
    lineSelector: (
      <DialLineSelect
        lines={voiceNumbers.map((n) => ({ id: n.id, e164: n.e164 }))}
        value={line?.id}
        onChange={setLineId}
        disabled={connectionState !== 'idle' && connectionState !== 'closed'}
        emptyText={`No voice-capable ${label} number is available yet. Add one at the carrier and sync it on the Numbers page.`}
      />
    ),
    onReconnect: device.init,
  };

  return (
    <DialWorkspace
      provider={dialProvider}
      line={{
        id: line?.id,
        e164: line?.e164 ?? null,
        country: 'US',
        loadError: numbers.isError,
      }}
      voice={voice}
    />
  );
}
