import { useQuery } from '@tanstack/react-query';
import { useParams } from 'react-router-dom';

import { DialWorkspace, type DialProvider } from '../components/dial-workspace';
import { useVoiceDevice } from '../hooks/use-voice-device';
import { api } from '../lib/api-client';

/**
 * The Twilio Dial page. Its body is the shared Dial workspace that every softphone
 * (BulkVS, SignalWire, VoIP.ms, Telnyx) now uses too; Twilio is the line with all of
 * it switched on: browser recording to R2, the Twilio backup copy, voicemail drop and
 * the call-quality panel.
 */
export function DialPage() {
  const { numberId } = useParams<{ numberId: string }>();
  const selectedNumber = useQuery({
    queryKey: ['numbers', numberId],
    queryFn: () => api.numbers.get(numberId!),
    enabled: Boolean(numberId),
  });
  const voice = useVoiceDevice();

  const provider: DialProvider = {
    key: 'twilio',
    name: 'Twilio',
    // The keys this page always used, so Recall and open status panels survive the update.
    storagePrefix: 'pstn-twilio',
    heading: `Dial · ${numberId}`,
    description:
      'Place a PSTN call from your selected Twilio number. Caller ID is locked to this number and cannot be spoofed.',
    twilio: voice,
    history: {
      key: ['calls', numberId],
      windowLabel: () => 'Last 30 days',
      analytics: () => api.calls.outboundAnalytics(numberId!, 30),
      lastDialed: () => api.calls.lastDialed(numberId!),
      lastDial: (destination) => api.calls.lastDial(numberId!, destination),
    },
  };

  return (
    <DialWorkspace
      provider={provider}
      line={{
        id: numberId,
        e164: selectedNumber.data?.phoneNumberE164 ?? null,
        country: selectedNumber.data?.country ?? null,
        loadError: selectedNumber.isError,
      }}
      voice={voice}
    />
  );
}
