import { checkSignalwireDestination } from '@pstn-twilio/shared';
import { useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';

import { DialWorkspace, type DialPhone, type DialProvider } from '../../components/dial-workspace';
import { MicrophonePicker } from '../../components/microphone-picker';
import { historyFromCalls, toDialStatus } from '../../lib/dial-history';
import {
  browserSupportsWebRtc,
  isLiveConnection,
  toDialConnectionState,
  useMicPermission,
} from '../../lib/sip-dial-phone';
import { useSwMicrophone } from '../hooks/use-sw-microphone';
import { isSwCallLive, swPhone, useSwPhone, type SwCallState } from '../hooks/use-sw-phone';
import { swApi } from '../lib/sw-api';
import { useSwLine } from '../lib/sw-line';

function progressOf(state: SwCallState) {
  switch (state) {
    case 'none':
      return 'none' as const;
    case 'ringing':
    case 'early_media':
      return 'ringing' as const;
    case 'active':
    case 'held':
      return 'connected' as const;
    case 'ended':
    case 'failed':
      return 'ended' as const;
    default:
      return 'setting-up' as const;
  }
}

/**
 * The SignalWire Dial page: the shared Dial workspace (the Twilio page's layout, sheet
 * dialer, sheet target and enrichment tools) over the SignalWire call server. As on
 * the Twilio page, the number is the one picked in the header ("Active number"), and
 * the Microphone card sits under the phone status.
 */
export function SwSheetDialPage() {
  const [params] = useSearchParams();
  const mic = useMicPermission();
  const phase = useSwPhone((state) => state.phase);
  const link = useSwPhone((state) => state.link);
  const swError = useSwPhone((state) => state.error);
  const bootstrap = useSwPhone((state) => state.bootstrap);
  const call = useSwPhone((state) => state.call);

  const { callerIds, line } = useSwLine();
  const microphone = useSwMicrophone(mic.state, isSwCallLive(call.state));

  const history = useMemo(
    () =>
      historyFromCalls(['signalwire', 'calls', line?.id ?? null], async () => {
        const page = await swApi.calls({ limit: 100 });
        return page.items
          .filter((c) => c.direction === 'OUTBOUND' && (!line || c.callerIdE164 === line.e164))
          .map((c) => ({
            id: c.id,
            destinationE164: c.destinationE164 ?? c.toE164,
            createdAt: c.createdAt,
            startedAt: c.startedAt,
            answeredAt: c.answeredAt,
            durationSeconds: c.durationSeconds,
            status: toDialStatus(c.status),
          }));
      }),
    [line],
  );

  const connectionState = toDialConnectionState(progressOf(call.state), 'OUTBOUND');
  const registered = link === 'registered';
  const canCallPstn = Boolean(bootstrap?.readiness.canCallPstn);

  const voice: DialPhone = {
    browserSupported: browserSupportsWebRtc(),
    registered,
    reconnecting: phase === 'starting' || (phase === 'ready' && link === 'connecting'),
    ready: phase === 'ready' && registered && Boolean(line) && canCallPstn,
    recoveryFailed:
      phase === 'unavailable' ||
      phase === 'blocked' ||
      link === 'registration-failed' ||
      link === 'disconnected',
    micPermission: mic.state,
    requestMicPermission: mic.request,
    active: isLiveConnection(connectionState),
    canSendDigits: connectionState === 'open',
    connectionState,
    isMuted: call.muted,
    error:
      swError ??
      (bootstrap && !canCallPstn
        ? 'Outbound PSTN calling is not available on this SignalWire account yet.'
        : bootstrap && callerIds.length === 0
          ? 'No SignalWire caller ID is assigned to you yet, so there is no number to call from.'
          : null),
    callNotice: call.state === 'none' ? null : call.notice,
    toggleMute: () => swPhone.toggleMute(),
    hangup: () => swPhone.hangup(),
    sendDigits: (digits) => swPhone.sendDtmf(digits),
    makeCall: async (callerIdId, destination) => {
      await swPhone.callNumber(destination, callerIdId);
      return isSwCallLive(useSwPhone.getState().call.state) ? {} : null;
    },
  };

  const provider: DialProvider = {
    key: 'signalwire',
    name: 'SignalWire',
    storagePrefix: 'pstn-signalwire',
    heading: 'Dial · SignalWire',
    description:
      'Place a PSTN call from your selected SignalWire number. Caller ID is locked to this number and cannot be spoofed. US and Canada numbers only.',
    checkDestination: (destination) => {
      const verdict = checkSignalwireDestination(destination);
      return verdict.allowed ? null : verdict.message;
    },
    history,
    deviceExtras: (
      <MicrophonePicker voice={microphone} note="The choice applies from the next call." />
    ),
    onReconnect: () => void swPhone.reconnect(),
  };

  return (
    <DialWorkspace
      provider={provider}
      line={{ id: line?.id, e164: line?.e164 ?? null, country: 'US', loadError: false }}
      voice={voice}
      initialDestination={params.get('number') ?? undefined}
    />
  );
}
