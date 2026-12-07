import { Injectable } from '@nestjs/common';
import type { SoftphoneDialCheckDto } from '@pstn-twilio/shared';
import { checkDestination } from '@pstn-twilio/shared';

import { PrismaService } from '../../../prisma/prisma.service';
import { SoftphoneConfig } from '../../../softphone/softphone.config';
import type {
  CallerIdCheck,
  ProviderCapabilities,
  ProviderHealth,
  TelephonyProvider,
} from '../telephony-provider.interface';

/**
 * FreeSWITCH — the media server and call-control provider.
 *
 * This adapter does not talk to FreeSWITCH itself. The media server has no inbound
 * management port (see AD-6), so every fact it asserts arrives through the bridge
 * and every command leaves through the durable queue. Keeping that boundary in one
 * place is why the rest of the API can treat "is calling possible" as a single
 * question.
 *
 * The capability list is deliberately conservative and reflects what the shipped
 * configuration actually enables, not what FreeSWITCH can do in general.
 */
@Injectable()
export class FreeswitchProvider implements TelephonyProvider {
  readonly id = 'FREESWITCH' as const;

  readonly capabilities: ProviderCapabilities = {
    // Not a carrier: FreeSWITCH can only reach what its gateway can reach. The
    // destination verdict therefore delegates to the same policy the carrier uses,
    // so the two can never disagree.
    destinations: ['nanpa'],
    codecs: ['PCMU', 'PCMA', 'OPUS'],
    dtmf: ['rfc2833', 'inband', 'sip-info'],
    transport: ['udp', 'tcp', 'tls'],
    recording: true,
    stirShaken: false,
    e911: false,
    hold: true,
    // Attended transfer needs an in-dialog REFER plus a second browser leg; the
    // shipped dialplan does not enable it, so it is not advertised.
    transfer: ['blind'],
  };

  constructor(
    private readonly config: SoftphoneConfig,
    private readonly prisma: PrismaService,
  ) {}

  isConfigured(): boolean {
    return this.config.env.enabled && this.config.env.wssUrl !== null;
  }

  async health(): Promise<ProviderHealth> {
    const report = await this.prisma.softphoneCallEvent.findFirst({
      where: { eventType: 'BRIDGE_STATUS' },
      orderBy: { receivedAt: 'desc' },
      select: { payload: true, receivedAt: true },
    });
    const fresh = report ? Date.now() - report.receivedAt.getTime() < 5 * 60 * 1000 : false;
    const payload = (report?.payload ?? null) as Record<string, unknown> | null;

    return {
      configured: this.isConfigured(),
      reachable: fresh && payload?.reachable === true,
      detail: !this.isConfigured()
        ? 'Softphone is not enabled on this environment.'
        : !report
          ? 'The bridge has not reported yet.'
          : fresh
            ? 'Reported by the bridge within the last five minutes.'
            : 'The last bridge report is stale; the media server state is unknown.',
      observedAt: new Date().toISOString(),
    };
  }

  checkDestination(raw: string): SoftphoneDialCheckDto {
    return checkDestination(raw);
  }

  async validateCallerId(e164: string): Promise<CallerIdCheck> {
    const number = await this.prisma.softphoneNumber.findUnique({
      where: { phoneNumberE164: e164 },
      select: { active: true, capabilitiesVoice: true, outboundEnabled: true },
    });
    if (!number) {
      return {
        valid: false,
        reason: 'not-owned',
        message: 'That caller ID is not a number on this account.',
      };
    }
    if (!number.active)
      return { valid: false, reason: 'not-active', message: 'That number is not active.' };
    if (!number.capabilitiesVoice || !number.outboundEnabled) {
      return {
        valid: false,
        reason: 'not-voice-capable',
        message: 'That number cannot place calls.',
      };
    }
    return { valid: true, message: 'Caller ID is valid.' };
  }
}
