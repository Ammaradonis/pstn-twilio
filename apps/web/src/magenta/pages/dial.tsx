import { normalizeDialablePhoneNumber } from '@pstn-twilio/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';

import { DialWorkspace, type DialPhone, type DialProvider } from '../../components/dial-workspace';
import { MagentaCallStrip } from '../components/call-strip';
import { MagentaLineReadiness } from '../components/line-readiness';
import { useMagentaPhone } from '../hooks/use-magenta-phone';
import { useMagentaLine } from '../lib/magenta-line';
import { magentaHistory } from '../lib/sheets';

/**
 * The eSIM Dial page.
 *
 * Body: the same shared Dial workspace as the Twilio page and every carrier portal —
 * the same sheet dialer with its big Next button, the same Sheet target pickers, the
 * same outbound performance card, Recall, the "dialed before" warning and the same
 * post-call status panel that writes the Google Sheet row. The difference is the phone
 * behind it: `makeCall` opens a `tel:` link instead of starting a WebRTC call, so the
 * call leaves through the Magenta eSIM in the iPhone, on the user's own number, inside
 * the flat rate they already pay for.
 */

/** Premium-rate Austrian numbers are charged on top of the flat rate; refuse them. */
function refusePremiumRate(destinationE164: string): string | null {
  if (/^\+43(900|901|930)/.test(destinationE164)) {
    return 'Austrian premium-rate numbers (0900, 0901, 0930) are billed separately on top of your flat rate. Dial this one in the phone app if you meant it.';
  }
  return null;
}

export function MagentaDialPage() {
  const [params] = useSearchParams();
  const phone = useMagentaPhone();
  const { line } = useMagentaLine();
  const queryClient = useQueryClient();
  const history = useMemo(() => magentaHistory(line.e164), [line.e164]);

  // The number a link put in the field, e.g. from Contacts. Never dialled by itself.
  const initialDestination = useMemo(() => {
    const requested = params.get('to');
    if (!requested) return undefined;
    return normalizeDialablePhoneNumber(requested, 'AT') ?? undefined;
  }, [params]);

  // A finished call changes what Recall, the repeat-dial warning and the Outbound
  // performance card read.
  useEffect(() => {
    if (!phone.justEnded) return;
    void queryClient.invalidateQueries({ queryKey: ['magenta', 'calls'] });
  }, [phone.justEnded, queryClient]);

  const dialing = phone.session !== null;

  const voice: DialPhone = useMemo(
    () => ({
      // Nothing about this line needs WebRTC, but the workspace asks first.
      browserSupported: true,
      registered: true,
      reconnecting: false,
      ready: Boolean(line.e164),
      recoveryFailed: false,
      micPermission: 'granted',
      requestMicPermission: async () => true,
      active: dialing,
      canSendDigits: false,
      connectionState: dialing ? 'pending' : 'idle',
      isMuted: false,
      error: line.e164 ? null : 'Set your Magenta number in Settings before dialling.',
      callNotice: null,
      toggleMute: () => undefined,
      hangup: () => phone.finish(),
      sendDigits: () => undefined,
      makeCall: async (_lineId, destination) => {
        if (!line.e164) return null;
        const started = phone.dial(destination, line.e164);
        return started ? { callId: phone.session?.id ?? 'magenta' } : null;
      },
    }),
    [dialing, line.e164, phone],
  );

  const provider: DialProvider = useMemo(
    () => ({
      key: 'magenta',
      name: 'Magenta eSIM',
      storagePrefix: 'magenta',
      heading: 'Dial · Magenta eSIM',
      description:
        "Call hands the number to your iPhone's Phone app, so the call is a normal call on your own Magenta number, inside the flat rate you already pay. This page keeps the sheet, the statuses and the history around it.",
      history,
      checkDestination: refusePremiumRate,
      readinessPanel: <MagentaLineReadiness line={line} />,
      // Mute and Hangup would be lies: the audio and the call are in the Phone app.
      deviceControlsHidden: true,
      connectionLabels: {
        idle: 'No call. Enter a number or press Next — the phone app dials it.',
        pending: 'Dialling on your eSIM… the call itself is in the Phone app.',
      },
      notices: (
        <div className="rounded border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900">
          <p className="font-semibold">One tap each, and no emergency calls from this page</p>
          <p className="mt-1">
            Every call needs your own tap on the number, which is what keeps this ordinary use of
            your own phone. Dial 112 directly in the phone app in an emergency, not from here. Calls
            are not recorded.
          </p>
        </div>
      ),
      onCallStatuses: (call, tags) => {
        phone.applyStatuses({ destinationE164: call.destinationE164, endedAt: call.endedAt }, tags);
        void queryClient.invalidateQueries({ queryKey: ['magenta', 'calls'] });
      },
    }),
    [history, line, phone, queryClient],
  );

  const theLine = {
    id: 'magenta-esim',
    e164: line.e164,
    country: 'AT',
    loadError: false,
  };

  return (
    <div className="space-y-4">
      <MagentaCallStrip phone={phone} />
      <DialWorkspace
        provider={provider}
        line={theLine}
        voice={voice}
        initialDestination={initialDestination}
      />
    </div>
  );
}
