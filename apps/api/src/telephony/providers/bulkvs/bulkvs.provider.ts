import { Injectable } from '@nestjs/common';
import type { SoftphoneDialCheckDto } from '@pstn-twilio/shared';
import { checkDestination, permittedDestinationE164 } from '@pstn-twilio/shared';

import { PrismaService } from '../../../prisma/prisma.service';
import { SoftphoneConfig } from '../../../softphone/softphone.config';
import type {
  CallerIdCheck,
  ProviderCapabilities,
  ProviderHealth,
  TelephonyProvider,
} from '../telephony-provider.interface';

/**
 * BulkVS — the PSTN carrier.
 *
 * Every capability asserted here comes from BulkVS's own published documentation
 * (see `docs/softphone/reference/bulkvs-reference.md` for the citations). The
 * negative assertions matter more than the positive ones:
 *
 *   - **No international termination.** Its documented footprint is the North
 *     American dialing plan. No international rate card is published.
 *   - **No Opus, no G.711a.** G.711u and G.729a are documented; nothing else is.
 *   - **No TLS on the trunk.** Port 5060, UDP or TCP. `_sips._tcp` has no SRV record.
 *   - **No published billing increment.** So no increment is asserted anywhere; the
 *     internal estimate is labelled as an estimate and reconciled from CDRs.
 *   - **Caller ID must be a number on the account**, in 10-digit, 11-digit or E.164
 *     form. Eleven digits is *not* mandatory, contrary to the requirements document.
 */
@Injectable()
export class BulkvsProvider implements TelephonyProvider {
  readonly id = 'BULKVS' as const;

  readonly capabilities: ProviderCapabilities = {
    destinations: ['nanpa'],
    codecs: ['PCMU', 'G729'],
    dtmf: ['rfc2833', 'inband'],
    transport: ['udp', 'tcp'],
    recording: false,
    stirShaken: true,
    e911: true,
    hold: true,
    transfer: ['blind'],
  };

  constructor(
    private readonly config: SoftphoneConfig,
    private readonly prisma: PrismaService,
  ) {}

  isConfigured(): boolean {
    // The SIP trunk works without the account API. Only CDR reconciliation needs it.
    return this.config.env.bulkvsSipDomain.length > 0;
  }

  async health(): Promise<ProviderHealth> {
    const accountApi =
      this.config.env.bulkvsUsername !== null && this.config.env.bulkvsApiKey !== null;
    return {
      configured: this.isConfigured(),
      // Deliberately honest: this method does not perform a live carrier probe.
      // A SIP OPTIONS ping is the bridge's job, and the carrier's own portal is the
      // authority on account state.
      reachable: false,
      detail: accountApi
        ? 'Trunk configured. Reachability is reported by the bridge from the gateway state; no live probe is made from the API.'
        : 'Trunk configured. No account API credentials, so carrier CDR reconciliation is disabled.',
      observedAt: new Date().toISOString(),
    };
  }

  checkDestination(raw: string): SoftphoneDialCheckDto {
    return checkDestination(raw);
  }

  async validateCallerId(e164: string): Promise<CallerIdCheck> {
    const normalized = permittedDestinationE164(e164);
    if (!normalized) {
      return {
        valid: false,
        reason: 'unsupported-format',
        message: 'BulkVS only accepts a US/Canada number that is on the account.',
      };
    }
    const number = await this.prisma.softphoneNumber.findUnique({
      where: { phoneNumberE164: normalized },
      select: { active: true, capabilitiesVoice: true, provider: true },
    });
    if (!number) {
      return {
        valid: false,
        reason: 'not-owned',
        message:
          'That caller ID is not a number on this account. BulkVS rejects calls from numbers it does not hold.',
      };
    }
    if (!number.active) {
      return { valid: false, reason: 'not-active', message: 'That number is not active.' };
    }
    if (!number.capabilitiesVoice) {
      return {
        valid: false,
        reason: 'not-voice-capable',
        message: 'That number has no voice capability, so it cannot be a caller ID.',
      };
    }
    return { valid: true, message: 'Caller ID is owned and voice-capable.' };
  }

  /**
   * The caller-ID form FreeSWITCH hands to the carrier.
   *
   * BulkVS accepts 10-digit, 11-digit and E.164. The trunk's own dial plan setting
   * (`DialPlan: E164 | 10DIGITS | 11DIGITS`) decides the outbound RURI form, so this
   * returns the 11-digit form its documented RURI example uses and leaves E.164
   * presentation to the `From`/`PAI` the profile sets.
   */
  callerIdForCarrier(e164: string): string | null {
    const normalized = permittedDestinationE164(e164);
    if (!normalized) return null;
    return normalized.slice(1); // +1NPANXXXXXX -> 1NPANXXXXXX
  }
}
