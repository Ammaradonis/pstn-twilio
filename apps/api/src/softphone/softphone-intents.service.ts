import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import type { SoftphoneCallIntent, TelephonyProvider } from '@prisma/client';
import type {
  SoftphoneOutboundPreparationDto,
  SoftphonePrepareOutboundInput,
} from '@pstn-twilio/shared';
import { checkDestination, permittedDestinationE164 } from '@pstn-twilio/shared';

import { AuditService } from '../audit/audit.service';
import { PrismaService } from '../prisma/prisma.service';

import { isSoftphoneSipUsername } from './softphone-credentials';
import { SoftphoneConfig } from './softphone.config';

/**
 * Outbound call authorization.
 *
 * The browser never dials a number the server has not authorized. The flow is:
 *
 *   1. `prepare()` — runs every pre-call check, then creates a single-use intent
 *      bound to (user, device, number, destination, caller ID) with a 2-minute TTL.
 *   2. The browser places the SIP INVITE with the intent id.
 *   3. `consume()` — atomically flips the intent from unused to used, in one
 *      UPDATE guarded on `consumedAt IS NULL AND expiresAt > now()`. Two concurrent
 *      attempts cannot both win, and neither can reuse an intent for a second call.
 *
 * The FreeSWITCH dialplan independently re-checks the destination, so a compromised
 * API cannot widen the policy on its own — see the second layer in AD-3.
 */

export const INTENT_TTL_MS = 2 * 60 * 1000;

export type ConsumeResult =
  | { ok: true; intent: SoftphoneCallIntent }
  | { ok: false; reason: 'missing' | 'expired' | 'already-consumed' | 'mismatch' };

/** Why FreeSWITCH was told not to route a call. Logged and audited, never sent to the device. */
export type SwitchRefusalReason =
  | 'no-intent'
  | 'no-auth-user'
  | 'no-call-id'
  | 'bad-destination'
  | 'unknown-credential'
  | 'credential-revoked'
  | 'device-mismatch'
  | 'destination-mismatch'
  | 'number-unavailable'
  | 'missing'
  | 'expired'
  | 'already-consumed'
  | 'mismatch';

export type SwitchAuthorization =
  | {
      ok: true;
      intentId: string;
      userId: string;
      deviceId: string;
      callerIdE164: string;
      destinationE164: string;
      recordCall: boolean;
      /**
       * Which carrier owns the number the intent was minted for. The dialplan the
       * API returns uses this to choose the FreeSWITCH gateway, so the gateway is
       * never taken from the INVITE. `BULKVS` keeps the existing behaviour
       * (`$${carrier_gateway_name}`); `VOIPMS`/`TELNYX` are served by the second
       * `mod_xml_curl` dialplan binding, which refuses to touch a `BULKVS` intent.
       */
      provider: TelephonyProvider;
    }
  | { ok: false; reason: SwitchRefusalReason; userId?: string };

const INTENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** FreeSWITCH channel UUIDs. */
const CALL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The shape of a destination verdict. Declared structurally so a provider can
 * supply its own policy without this service importing that provider's module.
 */
export interface PrepareDestinationCheck {
  allowed: boolean;
  normalized: string | null;
  destinationClass: string;
  reason: string | null;
  message: string;
}

/** Additive options. Calling `prepare` without them behaves exactly as before. */
export interface PrepareOptions {
  /** When set, the number must belong to this provider or the call is refused. */
  provider?: TelephonyProvider;
  /** Destination policy. Defaults to the BulkVS/NANPA policy. */
  checkDestination?: (raw: string) => PrepareDestinationCheck;
}

@Injectable()
export class SoftphoneIntentsService {
  private readonly logger = new Logger(SoftphoneIntentsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: SoftphoneConfig,
    private readonly audit: AuditService,
  ) {}

  async prepare(
    userId: string,
    deviceId: string,
    input: SoftphonePrepareOutboundInput,
    options: PrepareOptions = {},
  ): Promise<SoftphoneOutboundPreparationDto> {
    const settings = await this.prisma.softphoneSettings.findUnique({ where: { userId } });
    const device = await this.prisma.softphoneDevice.findUnique({ where: { id: deviceId } });
    if (!device || device.userId !== userId || device.revokedAt) {
      throw new ForbiddenException('This device is not enrolled for softphone calling.');
    }

    const number = await this.prisma.softphoneNumber.findUnique({
      where: { id: input.phoneNumberId },
    });
    if (!number || number.userId !== userId) throw new NotFoundException('Number not found.');
    // Provider isolation, enforced here and not only in the controller: an intent can
    // only ever be minted against a number that belongs to the provider whose
    // namespace asked for it. NotFound rather than Forbidden, so the response cannot
    // be used to probe for another provider's number ids.
    if (options.provider && number.provider !== options.provider) {
      throw new NotFoundException('Number not found.');
    }
    if (!number.active) throw new BadRequestException('That number is not active.');
    if (!number.capabilitiesVoice) throw new BadRequestException('That number cannot make calls.');
    if (!number.outboundEnabled) {
      throw new BadRequestException('Outbound calling is switched off for that number.');
    }

    // The destination policy is injected, with the BulkVS one as the default. That
    // keeps one implementation of intent minting and spending limits for every
    // provider while letting each carrier keep its own dialling rules.
    const destination = (options.checkDestination ?? checkDestination)(input.destinationNumber);
    if (!destination.allowed || !destination.normalized) {
      // Every refusal keeps its own reason; nothing is collapsed into "invalid".
      await this.audit
        .log({
          userId,
          action: 'softphone.outbound_rejected',
          entityType: 'softphone_number',
          entityId: number.id,
          metadata: { reason: destination.reason, destinationClass: destination.destinationClass },
        })
        .catch(() => undefined);
      throw new BadRequestException({ message: destination.message, reason: destination.reason });
    }

    // Caller ID is never client-supplied: it is the number's own E.164, which is the
    // only value BulkVS will accept for a number on the account.
    const callerId = number.phoneNumberE164;

    await this.assertSpendingLimits(
      userId,
      settings?.maxConcurrentCalls ?? 2,
      settings?.maxDailyMinutes ?? 300,
    );

    const recordCall = Boolean(input.recordCall) && (settings?.recordingEnabled ?? false);

    const expiresAt = new Date(Date.now() + INTENT_TTL_MS);
    const intent = await this.prisma.softphoneCallIntent.create({
      data: {
        userId,
        deviceId,
        phoneNumberId: number.id,
        destinationE164: destination.normalized,
        callerIdE164: callerId,
        destinationClass: destination.destinationClass,
        recordCall,
        expiresAt,
      },
    });

    await this.audit
      .log({
        userId,
        action: 'softphone.outbound_prepared',
        entityType: 'softphone_call_intent',
        entityId: intent.id,
        metadata: { destinationClass: destination.destinationClass, recordCall },
      })
      .catch(() => undefined);

    return {
      intentId: intent.id,
      phoneNumberId: number.id,
      callerIdE164: callerId,
      destinationE164: destination.normalized,
      // The dialplan turns this into `sofia/gateway/bulkvs/<number>`; the browser
      // only needs a URI it can send an INVITE to.
      requestUri: `sip:${destination.normalized.replace(/^\+/, '')}@${this.config.env.sipDomain}`,
      expiresAt: expiresAt.toISOString(),
      recordCall,
    };
  }

  /**
   * Claims an intent for one call. The WHERE clause is the concurrency control:
   * `consumedAt IS NULL` means a second caller updates zero rows.
   */
  async consume(intentId: string, providerCallId: string): Promise<ConsumeResult> {
    const now = new Date();
    const claimed = await this.prisma.softphoneCallIntent.updateMany({
      where: { id: intentId, consumedAt: null, expiresAt: { gt: now } },
      data: { consumedAt: now, consumedByCallId: providerCallId },
    });

    const intent = await this.prisma.softphoneCallIntent.findUnique({ where: { id: intentId } });
    if (!intent) return { ok: false, reason: 'missing' };
    if (claimed.count === 1) return { ok: true, intent };

    if (intent.consumedByCallId === providerCallId) {
      // A bridge retry for the SAME call is not a second call. This is what lets a
      // re-delivered event be idempotent instead of being rejected as fraud.
      return { ok: true, intent };
    }
    if (intent.consumedAt) return { ok: false, reason: 'already-consumed' };
    return { ok: false, reason: 'expired' };
  }

  /**
   * The switch-side half of outbound authorization, asked by FreeSWITCH (through the
   * `mod_xml_curl` dialplan binding) for every call a browser places.
   *
   * Everything that decides the call comes from the server, not from the device:
   *   - `sipUsername` is `sip_auth_username`, which FreeSWITCH sets only after the
   *     INVITE passed digest authentication against our directory;
   *   - the caller ID is the intent's, i.e. the owning number's own E.164;
   *   - the destination must be the one the intent was minted for.
   * The only device-supplied value is the intent id, and it is worth nothing on its
   * own: it must belong to the device that authenticated, be unexpired and unused.
   *
   * Every check runs BEFORE the intent is consumed, so a wrong device or a wrong number
   * cannot burn somebody else's intent.
   */
  async authorizeSwitchCall(input: {
    intentId: string;
    sipUsername: string;
    destination: string;
    providerCallId: string;
  }): Promise<SwitchAuthorization> {
    if (!INTENT_ID.test(input.intentId)) return { ok: false, reason: 'no-intent' };
    if (!isSoftphoneSipUsername(input.sipUsername)) return { ok: false, reason: 'no-auth-user' };
    if (!CALL_ID.test(input.providerCallId)) return { ok: false, reason: 'no-call-id' };
    const destination = permittedDestinationE164(input.destination);
    if (!destination) return { ok: false, reason: 'bad-destination' };

    const credential = await this.prisma.softphoneCredential.findUnique({
      where: { username: input.sipUsername },
      include: { device: { select: { id: true, userId: true, revokedAt: true } } },
    });
    if (!credential) return { ok: false, reason: 'unknown-credential' };
    const userId = credential.device.userId;
    if (
      credential.revokedAt ||
      credential.expiresAt.getTime() <= Date.now() ||
      credential.device.revokedAt
    ) {
      return { ok: false, reason: 'credential-revoked', userId };
    }

    const intent = await this.prisma.softphoneCallIntent.findUnique({
      where: { id: input.intentId },
    });
    if (!intent) return { ok: false, reason: 'missing', userId };
    if (intent.deviceId !== credential.deviceId || intent.userId !== userId) {
      return { ok: false, reason: 'device-mismatch', userId };
    }
    if (intent.destinationE164 !== destination) {
      return { ok: false, reason: 'destination-mismatch', userId };
    }

    // The number may have been switched off or released since the intent was minted.
    const number = await this.prisma.softphoneNumber.findUnique({
      where: { id: intent.phoneNumberId },
    });
    if (
      !number ||
      number.userId !== userId ||
      !number.active ||
      !number.capabilitiesVoice ||
      !number.outboundEnabled ||
      number.phoneNumberE164 !== intent.callerIdE164
    ) {
      return { ok: false, reason: 'number-unavailable', userId };
    }

    const claimed = await this.consume(intent.id, input.providerCallId);
    if (!claimed.ok) return { ok: false, reason: claimed.reason, userId };

    await this.audit
      .log({
        userId,
        action: 'softphone.outbound_authorized_at_switch',
        entityType: 'softphone_call_intent',
        entityId: intent.id,
        metadata: { providerCallId: input.providerCallId },
      })
      .catch(() => undefined);

    return {
      ok: true,
      intentId: intent.id,
      userId,
      deviceId: intent.deviceId,
      callerIdE164: intent.callerIdE164,
      destinationE164: intent.destinationE164,
      recordCall: intent.recordCall,
      provider: number.provider,
    };
  }

  async findByCallId(providerCallId: string): Promise<SoftphoneCallIntent | null> {
    return this.prisma.softphoneCallIntent.findFirst({
      where: { consumedByCallId: providerCallId },
      orderBy: { createdAt: 'desc' },
    });
  }

  /**
   * Which provider an intent belongs to, without consuming it.
   *
   * The second `mod_xml_curl` dialplan binding (the one that serves VoIP.ms and
   * Telnyx) runs before the BulkVS binding, and must answer "not mine" without
   * touching a BulkVS intent. Checking the provider here rather than authorizing
   * first is what keeps that ordering safe.
   */
  async providerForIntent(intentId: string): Promise<TelephonyProvider | null> {
    if (!INTENT_ID.test(intentId)) return null;
    const intent = await this.prisma.softphoneCallIntent.findUnique({
      where: { id: intentId },
      select: { phoneNumber: { select: { provider: true } } },
    });
    return intent?.phoneNumber?.provider ?? null;
  }

  /** Removes intents that can no longer be used. Called on a timer by the module. */
  async prune(olderThanMs = 24 * 60 * 60 * 1000): Promise<number> {
    const cutoff = new Date(Date.now() - olderThanMs);
    const result = await this.prisma.softphoneCallIntent.deleteMany({
      where: { createdAt: { lt: cutoff } },
    });
    if (result.count > 0)
      this.logger.log(`Pruned ${result.count} expired softphone call intent(s)`);
    return result.count;
  }

  private async assertSpendingLimits(
    userId: string,
    maxConcurrent: number,
    maxDailyMinutes: number,
  ): Promise<void> {
    const [live, todayMinutes] = await Promise.all([
      this.prisma.softphoneCall.count({
        where: {
          userId,
          status: { in: ['INITIATED', 'RINGING', 'ANSWERED', 'HELD'] },
        },
      }),
      this.dailyConnectedSeconds(userId),
    ]);

    if (live >= maxConcurrent) {
      throw new BadRequestException({
        message: `This account already has ${live} call(s) in progress, which is the limit.`,
        reason: 'concurrent_limit_reached',
      });
    }
    if (todayMinutes >= maxDailyMinutes * 60) {
      throw new BadRequestException({
        message: `The daily calling limit of ${maxDailyMinutes} minutes has been reached.`,
        reason: 'daily_limit_reached',
      });
    }
  }

  private async dailyConnectedSeconds(userId: string): Promise<number> {
    const startOfDay = new Date();
    startOfDay.setUTCHours(0, 0, 0, 0);
    const aggregate = await this.prisma.softphoneCall.aggregate({
      where: { userId, createdAt: { gte: startOfDay }, answeredAt: { not: null } },
      _sum: { billableSeconds: true },
    });
    return aggregate._sum.billableSeconds ?? 0;
  }
}
