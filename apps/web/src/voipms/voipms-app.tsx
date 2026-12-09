import { PstnProviderApp } from '../pstn/pstn-app';

/**
 * The VoIP.ms portal, mounted at `/voipms/*`.
 *
 * It renders the shared carrier shell with `provider="VOIPMS"`; that is the only
 * difference from `/telnyx`. Every API path, number, call, message and diagnostic it
 * touches is namespaced by the provider on the server, so the two portals cannot mix
 * records even though they look alike.
 */
export function VoipmsApp() {
  return <PstnProviderApp provider="VOIPMS" />;
}
