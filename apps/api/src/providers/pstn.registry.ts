import type { PstnProvider } from '@pstn-twilio/shared';

/**
 * Static facts that map an application provider to its FreeSWITCH wiring.
 *
 * This exists so that the three places that must agree — the dialplan the API
 * generates, the Sofia profile that terminates the call, and the diagnostics page
 * — read one table instead of three copies of a string. It is the reason a VoIP.ms
 * call can never be routed through the Telnyx gateway: the gateway name is derived
 * from the provider by this function, and the provider is derived from the number
 * row, never from anything the browser sent.
 *
 * `carrierContext` is the dialplan context the carrier-facing Sofia profile routes
 * inbound INVITEs into. `profile` is the Sofia profile name. Both are asserted
 * against the deployed FreeSWITCH configuration by `infra/verify/` scripts and by
 * the diagnostics check, so a rename on one side cannot silently disable inbound.
 */
export interface PstnProviderWiring {
  id: PstnProvider;
  /** FreeSWITCH gateway name. Unique per provider, by construction. */
  gateway: string;
  /** Sofia profile that terminates this carrier inbound. */
  profile: string;
  /** Dialplan context that profile routes into. */
  carrierContext: string;
  /** Env-var names holding the gateway's SIP identity, for diagnostics only. */
  env: {
    username: string;
    password: string;
    proxy: string;
  };
}

export const PSTN_WIRING: Record<PstnProvider, PstnProviderWiring> = {
  VOIPMS: {
    id: 'VOIPMS',
    gateway: 'voipms_gateway',
    profile: 'voipms_carrier',
    carrierContext: 'voipms-carrier',
    env: {
      username: 'VOIP_MS_SIP_USERNAME',
      password: 'VOIP_MS_SIP_PASSWORD',
      proxy: 'VOIP_MS_SIP_POP',
    },
  },
  TELNYX: {
    id: 'TELNYX',
    gateway: 'telnyx_gateway',
    profile: 'telnyx_carrier',
    carrierContext: 'telnyx-carrier',
    env: {
      username: 'TELNYX_SIP_USERNAME',
      password: 'TELNYX_SIP_PASSWORD',
      proxy: 'TELNYX_SIP_PROXY',
    },
  },
};

/** The gateway a call on this provider must use. The only source of that answer. */
export function gatewayFor(provider: PstnProvider): string {
  return PSTN_WIRING[provider].gateway;
}

/** The dialplan context that provider's inbound INVITEs land in. */
export function carrierContextFor(provider: PstnProvider): string {
  return PSTN_WIRING[provider].carrierContext;
}

/** Reverse lookup, used by the dialplan controller: context → provider. */
export function providerForCarrierContext(context: string): PstnProvider | null {
  for (const wiring of Object.values(PSTN_WIRING)) {
    if (wiring.carrierContext === context) return wiring.id;
  }
  return null;
}

/** The Sofia profile that carries browser REGISTERs. Shared, and not provider-scoped. */
export const BROWSER_SIP_PROFILE = 'internal';

/** The browser-facing dialplan context. Shared by all providers on this switch. */
export const BROWSER_CONTEXT = 'softphone-internal';

/**
 * The dialplan context a PSTN provider's outbound leg enters. Today the bridge is
 * emitted directly from the authorized extension, so this is informational; it is
 * defined so a future transfer feature has one place to look.
 */
export function outboundContextFor(provider: PstnProvider): string {
  return `${provider.toLowerCase()}-outbound`;
}
