import { Injectable, NotImplementedException } from '@nestjs/common';
import type { SoftphoneDialCheckDto } from '@pstn-twilio/shared';

import type {
  CallerIdCheck,
  ProviderCapabilities,
  ProviderHealth,
  TelephonyProvider,
} from '../telephony-provider.interface';

/**
 * SignalWire — a declared, deliberately unimplemented provider slot.
 *
 * Why this file exists at all: the operator's local `.env` contains
 * `SIGNALWIRE_SPACE`, `SIGNALWIRE_PROJECT_ID` and `SIGNALWIRE_API_TOKEN`, and no
 * code referenced them. Rather than silently integrate a second carrier, ignore the
 * variables, or delete the question, the adapter interface gets a real second
 * implementation that:
 *
 *   - reports `isConfigured() === false` unconditionally, so nothing can select it;
 *   - throws `NotImplementedException` from every method it cannot honestly answer;
 *   - carries the reasoning below so the next engineer does not have to rediscover it.
 *
 * Facts that were checked before writing it:
 *
 *   - FreeSWITCH is stewarded by SignalWire, but a **self-hosted** FreeSWITCH needs
 *     no SignalWire cloud credential. There is no implicit dependency to satisfy.
 *   - The only SignalWire artefact this deployment touches is its apt repository
 *     (or its source), which authenticates with a **Personal Access Token** — a
 *     different credential class from `SIGNALWIRE_API_TOKEN`.
 *   - A `SPACE` + `PROJECT_ID` + `API_TOKEN` triple is the shape of SignalWire's
 *     *cloud REST API*, i.e. an alternative carrier. Adding one is a product
 *     decision with commercial and regulatory consequences (E911, STIR/SHAKEN,
 *     numbering), not a technical default.
 *
 * Consequence: these variables are inert, by design, and the diagnostics page says
 * so explicitly rather than implying a half-working integration.
 */
@Injectable()
export class SignalwireProvider implements TelephonyProvider {
  readonly id = 'SIGNALWIRE' as const;

  readonly capabilities: ProviderCapabilities = {
    destinations: [],
    codecs: [],
    dtmf: [],
    transport: [],
    recording: false,
    stirShaken: false,
    e911: false,
    hold: false,
    transfer: [],
  };

  isConfigured(): boolean {
    return false;
  }

  async health(): Promise<ProviderHealth> {
    return {
      configured: false,
      reachable: false,
      detail: 'Not implemented. No SignalWire integration exists on the call path.',
      observedAt: new Date().toISOString(),
    };
  }

  checkDestination(_raw: string): SoftphoneDialCheckDto {
    throw new NotImplementedException('SignalWire is not implemented as a provider.');
  }

  async validateCallerId(_e164: string): Promise<CallerIdCheck> {
    throw new NotImplementedException('SignalWire is not implemented as a provider.');
  }
}
