import { PstnProviderApp } from '../pstn/pstn-app';

/** The Telnyx portal, mounted at `/telnyx/*`. See the VoIP.ms entry for why it is a wrapper. */
export function TelnyxApp() {
  return <PstnProviderApp provider="TELNYX" />;
}
