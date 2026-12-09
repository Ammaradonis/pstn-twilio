import { checkDestination, type SoftphoneCallState } from '@pstn-twilio/shared';
import { useEffect, useMemo } from 'react';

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
import { AudioDevices } from '../components/audio-devices';
import { DialingScopeNotice, EmergencyNotice } from '../components/emergency-notice';
import { getState, useSoftphoneDevice } from '../hooks/use-softphone-device';
import { softphoneApi } from '../lib/softphone-api';

const ENDED: SoftphoneCallState[] = [
  'ending',
  'completed',
  'failed',
  'busy',
  'no-answer',
  'canceled',
  'declined',
];

function progressOf(state: SoftphoneCallState) {
  if (state === 'none') return 'none' as const;
  if (state === 'ringing') return 'ringing' as const;
  if (state === 'answered' || state === 'held' || state === 'reconnecting')
    return 'connected' as const;
  if (ENDED.includes(state)) return 'ended' as const;
  return 'setting-up' as const;
}

const FAILED_LINKS = [
  'disabled',
  'auth-failed',
  'network-unavailable',
  'media-unavailable',
  'manual-reconnect-required',
];

/**
 * The BulkVS Dial page: the shared Dial workspace (the Twilio page's layout, sheet dialer,
 * sheet target and enrichment tools) over the FreeSWITCH + BulkVS softphone.
 */
export function BulkvsDialPage() {
  const device = useSoftphoneDevice();
  const mic = useMicPermission();

  // The shell starts the device; this is a no-op when it already has.
  useEffect(() => {
    void device.init();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the runtime is idempotent
  }, []);

  const numbers = useMemo(
    () =>
      (device.bootstrap?.numbers ?? []).filter(
        (number) => number.active && number.outboundEnabled && number.capabilitiesVoice,
      ),
    [device.bootstrap],
  );
  const [lineId, setLineId] = usePersistedLine('pstn-bulkvs.line');
  const line = numbers.find((number) => number.id === lineId) ?? numbers[0];
  const lineE164 = line?.phoneNumberE164 ?? null;

  const history = useMemo(
    () =>
      historyFromCalls(['bulkvs', 'calls', line?.id ?? null], async () => {
        const page = await softphoneApi.calls({ direction: 'OUTBOUND', limit: 100 });
        return page.items
          .filter((call) => !line || call.phoneNumberId === line.id)
          .map((call) => ({
            id: call.id,
            destinationE164: call.destinationE164 ?? call.toE164,
            createdAt: call.createdAt,
            startedAt: call.startedAt,
            answeredAt: call.answeredAt,
            durationSeconds: call.durationSeconds,
            status: toDialStatus(call.status),
          }));
      }),
    [line],
  );

  const call = device.call;
  const connectionState = toDialConnectionState(progressOf(call.state), call.direction);
  const registered = device.linkState === 'registered';
  const micPermission =
    device.micPermission === 'unknown' || device.micPermission === 'prompt'
      ? mic.state
      : device.micPermission;

  const voice: DialPhone = {
    browserSupported: browserSupportsWebRtc(),
    registered,
    reconnecting: device.linkState === 'reconnecting',
    ready: registered && Boolean(line),
    recoveryFailed: device.manualReconnectRequired || FAILED_LINKS.includes(device.linkState),
    micPermission,
    requestMicPermission: mic.request,
    active: isLiveConnection(connectionState),
    canSendDigits: connectionState === 'open',
    connectionState,
    isMuted: call.isMuted,
    error: device.error ?? device.micError,
    callNotice: call.state === 'none' ? null : call.notice,
    toggleMute: device.toggleMute,
    hangup: device.hangup,
    sendDigits: device.sendDtmf,
    makeCall: async (phoneNumberId, destination, options) => {
      await device.makeCall({ phoneNumberId, destination, recordCall: options?.recordCall });
      const now = getState().call;
      return now.state !== 'none' && !ENDED.includes(now.state) ? { callId: now.callId } : null;
    },
  };

  const provider: DialProvider = {
    key: 'bulkvs',
    name: 'BulkVS',
    storagePrefix: 'pstn-bulkvs',
    heading: 'Dial · BulkVS',
    description:
      'Place a PSTN call from your selected BulkVS number. Caller ID is locked to this number and cannot be spoofed.',
    serverRecording: {
      hint: 'Recorded on the call server when recording is switched on for this line.',
    },
    checkDestination: (destination) => {
      const verdict = checkDestination(destination);
      return verdict.allowed ? null : verdict.message;
    },
    history,
    lineSelector: (
      <DialLineSelect
        lines={numbers.map((number) => ({
          id: number.id,
          e164: number.phoneNumberE164,
          label: number.friendlyName,
        }))}
        value={line?.id}
        onChange={setLineId}
        disabled={connectionState !== 'idle' && connectionState !== 'closed'}
        emptyText="No BulkVS number can place calls yet, so there is no caller ID to present."
      />
    ),
    deviceExtras: <AudioDevices device={device} />,
    notices: (
      <div className="space-y-2">
        <EmergencyNotice compact text={device.bootstrap?.emergencyNotice ?? ''} />
        <DialingScopeNotice />
      </div>
    ),
    onReconnect: () => void device.reconnect(),
  };

  return (
    <DialWorkspace
      provider={provider}
      line={{ id: line?.id, e164: lineE164, country: 'US', loadError: false }}
      voice={voice}
    />
  );
}
