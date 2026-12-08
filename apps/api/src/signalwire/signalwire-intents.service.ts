import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { SignalwireCallerId } from '@prisma/client';
import {
  checkSignalwireDestination,
  signalwireDestinationE164,
  type SignalwireCallIntentDto,
  type SignalwireIntentKind,
} from '@pstn-twilio/shared';

import { PrismaService } from '../prisma/prisma.service';

import { SignalwireAuditService } from './signalwire-audit.service';
import { maskSignalwireNumber } from './signalwire-crypto';
import { SignalwireDevicesService } from './signalwire-devices.service';
import { SignalwireIdentityService, type SignalwirePrincipal } from './signalwire-identity.service';
import { SignalwireStatusService } from './signalwire-status.service';
import { SignalwireConfig } from './signalwire.config';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LIVE_STATUSES = [
  'CREATED',
  'AUTHORIZED',
  'INITIATED',
  'RINGING',
  'EARLY_MEDIA',
  'IN_PROGRESS',
  'ON_HOLD',
] as const;
const FAILED_STATUSES = ['FAILED', 'REJECTED'] as const;

export type SignalwireSwitchDecision =
  | {
      ok: true;
      kind: SignalwireIntentKind;
      callId: string;
      intentId: string;
      deviceId: string;
      destinationE164: string | null;
      callerIdE164: string | null;
      gatewayName: string | null;
      maxCallSeconds: number;
    }
  | { ok: false; reason: string };

/**
 * Per-call authorization.
 *
 * `prepare` runs every policy check and mints an intent bound to
 *   user + device + caller ID + exact E.164 destination + kind + 5-minute expiry.
 *
 * `authorizeSwitchCall` is what FreeSWITCH's dialplan lookup calls. It is the only way a
 * call reaches the carrier, and it re-derives everything from the database:
 *   - the device from the DIGEST-AUTHENTICATED SIP username (not from anything the
 *     browser put in a header), so a stolen intent id is useless on another device;
 *   - the destination from the INVITE's Request-URI, which must equal the intent's;
 *   - the caller ID from the database row (the browser never chooses it);
 * and it consumes the intent with an atomic `updateMany … WHERE consumed_at IS NULL AND
 * expires_at > now()`. A second INVITE with the same intent (a replay, or two tabs racing)
 * loses that update and is refused. A re-lookup for the SAME switch call uuid (FreeSWITCH
 * can re-run the dialplan) is answered idempotently.
 */
@Injectable()
export class SignalwireIntentsService {
  private readonly logger = new Logger(SignalwireIntentsService.name);

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(SignalwireConfig) private readonly config: SignalwireConfig,
    @Inject(SignalwireDevicesService) private readonly devices: SignalwireDevicesService,
    @Inject(SignalwireIdentityService) private readonly identity: SignalwireIdentityService,
    @Inject(SignalwireAuditService) private readonly audit: SignalwireAuditService,
    @Inject(SignalwireStatusService) private readonly status: SignalwireStatusService,
  ) {}

  async prepare(
    user: SignalwirePrincipal,
    input: {
      deviceId: string;
      kind?: SignalwireIntentKind;
      destination?: string;
      callerIdId?: string | null;
    },
    ip?: string,
  ): Promise<SignalwireCallIntentDto> {
    const env = this.config.env;
    if (!env.enabled)
      throw new ServiceUnavailableException(
        'The SignalWire platform is not enabled on this server.',
      );
    if (!this.config.sipConfigured)
      throw new ServiceUnavailableException('The SignalWire call server is not configured yet.');
    const kind: SignalwireIntentKind = input.kind === 'echo' ? 'echo' : 'pstn';
    const device = await this.devices.requireOwnedDevice(user.id, input.deviceId);

    let destinationE164: string | null = null;
    let callerId: SignalwireCallerId | null = null;
    if (kind === 'pstn') {
      const check = checkSignalwireDestination(input.destination ?? '');
      if (!check.allowed || !check.normalized) {
        await this.audit.log({
          userId: user.id,
          action: 'signalwire.call_refused',
          metadata: { reason: check.reason, destinationClass: check.destinationClass },
          ipAddress: ip ?? null,
        });
        throw new BadRequestException({ message: check.message, reason: check.reason });
      }
      destinationE164 = check.normalized;
      callerId = await this.resolveCallerId(user.id, input.callerIdId ?? null);
      await this.assertNotSuppressed(user, destinationE164);
    }

    await this.assertWithinLimits(user.id, kind);

    const now = new Date();
    // One live intent per device: an older, unused one can no longer be redeemed, so a
    // retry can never authorize the previous (different) destination.
    await this.prisma.signalwireCallIntent.updateMany({
      where: { deviceId: device.id, consumedAt: null, expiresAt: { gt: now } },
      data: { expiresAt: now, rejectedReason: 'superseded' },
    });
    const intent = await this.prisma.signalwireCallIntent.create({
      data: {
        userId: user.id,
        deviceId: device.id,
        kind,
        callerIdId: callerId?.id ?? null,
        callerIdE164: callerId?.e164 ?? null,
        destinationE164,
        recordCall: false,
        expiresAt: new Date(now.getTime() + env.intentTtlSeconds * 1000),
      },
    });
    await this.audit.log({
      userId: user.id,
      action: 'signalwire.call_authorized',
      entityType: 'SignalwireCallIntent',
      entityId: intent.id,
      ipAddress: ip ?? null,
      metadata: { kind, destination: maskSignalwireNumber(destinationE164), deviceId: device.id },
    });
    const sipDomain = env.sipDomain as string;
    return {
      intentId: intent.id,
      kind,
      deviceId: device.id,
      destinationE164,
      callerIdId: callerId?.id ?? null,
      callerIdE164: callerId?.e164 ?? null,
      expiresAt: intent.expiresAt.toISOString(),
      sipTarget:
        kind === 'echo'
          ? `sip:${env.echoExtension}@${sipDomain}`
          : `sip:${destinationE164}@${sipDomain}`,
    };
  }

  private async resolveCallerId(
    userId: string,
    requestedId: string | null,
  ): Promise<SignalwireCallerId> {
    let id = requestedId;
    if (!id) {
      const settings = await this.prisma.signalwireSettings.findUnique({ where: { userId } });
      id = settings?.defaultCallerIdId ?? null;
    }
    const candidates = await this.prisma.signalwireCallerId.findMany({
      where: { userId, active: true, gatewayName: { not: null }, verifiedAt: { not: null } },
      orderBy: { createdAt: 'asc' },
    });
    const chosen = id
      ? candidates.find((c) => c.id === id)
      : candidates.length === 1
        ? candidates[0]
        : undefined;
    if (!chosen) {
      throw new ConflictException(
        candidates.length === 0
          ? 'No SignalWire caller ID is authorized for this account yet. An owner must register a purchased or verified number and its gateway.'
          : 'Choose one of your authorized SignalWire caller IDs.',
      );
    }
    return chosen;
  }

  private async assertNotSuppressed(user: SignalwirePrincipal, e164: string): Promise<void> {
    const own = await this.prisma.signalwireSuppression.findUnique({ where: { e164 } });
    // The shared business do-not-call list is READ, never written, from here.
    const shared = this.config.env.honorSharedDnc
      ? await this.prisma.doNotCallNumber.findUnique({ where: { e164 }, select: { e164: true } })
      : null;
    if (own || shared) {
      await this.audit.log({
        userId: user.id,
        action: 'signalwire.call_refused',
        metadata: {
          reason: 'suppressed',
          list: own ? 'signalwire' : 'shared_dnc',
          destination: maskSignalwireNumber(e164),
        },
      });
      throw new ForbiddenException('This number is on the do-not-call list and cannot be dialed.');
    }
  }

  private async assertWithinLimits(userId: string, kind: SignalwireIntentKind): Promise<void> {
    const env = this.config.env;
    const now = Date.now();
    const liveSince = new Date(now - (env.maxCallSeconds + 300) * 1000);
    const [userLive, accountLive] = await Promise.all([
      this.prisma.signalwireCall.count({
        where: { userId, status: { in: [...LIVE_STATUSES] }, createdAt: { gte: liveSince } },
      }),
      this.prisma.signalwireCall.count({
        where: { status: { in: [...LIVE_STATUSES] }, createdAt: { gte: liveSince } },
      }),
    ]);
    if (userLive >= env.maxConcurrentCallsPerUser) {
      throw new ConflictException('You already have a call in progress on the SignalWire line.');
    }
    if (accountLive >= env.maxConcurrentCallsAccount) {
      throw new ConflictException(
        'The SignalWire line is at its concurrent-call limit. Try again when a call ends.',
      );
    }
    if (kind === 'echo') return;
    const dayAgo = new Date(now - 86_400_000);
    const today = await this.prisma.signalwireCallIntent.count({
      where: { userId, kind: 'pstn', consumedAt: { gte: dayAgo } },
    });
    if (today >= env.dailyCallLimit) {
      throw new HttpException(
        `The daily limit of ${env.dailyCallLimit} SignalWire calls has been reached.`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    const windowStart = new Date(now - env.repeatedFailureWindowMinutes * 60_000);
    const recent = await this.prisma.signalwireCall.findMany({
      where: { userId, createdAt: { gte: windowStart } },
      orderBy: { createdAt: 'desc' },
      take: env.repeatedFailureThreshold,
      select: { status: true },
    });
    if (
      recent.length >= env.repeatedFailureThreshold &&
      recent.every((call) => (FAILED_STATUSES as readonly string[]).includes(call.status))
    ) {
      await this.audit.log({
        userId,
        action: 'signalwire.repeated_failures_pause',
        metadata: { failures: recent.length },
      });
      throw new HttpException(
        `Calling is paused: the last ${recent.length} calls failed. Check Diagnostics before trying again.`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  // -------------------------------------------------------------------------
  // Switch-time authorization (mod_xml_curl dialplan binding)
  // -------------------------------------------------------------------------

  async authorizeSwitchCall(input: {
    intentId: string;
    sipUsername: string;
    destination: string;
    fsCallUuid: string;
  }): Promise<SignalwireSwitchDecision> {
    const env = this.config.env;
    if (!env.enabled) return this.refuse('platform_disabled');
    if (!UUID.test(input.intentId)) return this.refuse('missing_intent');
    if (!UUID.test(input.fsCallUuid)) return this.refuse('missing_call_uuid');
    const fsCallUuid = input.fsCallUuid.toLowerCase();

    const credential = await this.devices.activeCredential(input.sipUsername);
    if (!credential) return this.refuse('unknown_or_revoked_credential', input.intentId);
    if (!(await this.identity.userMayUsePlatform(credential.userId)))
      return this.refuse('account_not_permitted', input.intentId);

    const intent = await this.prisma.signalwireCallIntent.findUnique({
      where: { id: input.intentId },
    });
    if (!intent) return this.refuse('unknown_intent');
    if (intent.userId !== credential.userId) return this.refuse('wrong_user', intent.id);
    if (intent.deviceId !== credential.deviceId) return this.refuse('wrong_device', intent.id);

    let destinationE164: string | null = null;
    let callerId: SignalwireCallerId | null = null;
    if (intent.kind === 'echo') {
      if (input.destination !== env.echoExtension)
        return this.refuse('modified_destination', intent.id);
    } else {
      destinationE164 = signalwireDestinationE164(input.destination);
      if (!destinationE164) return this.refuse('destination_not_permitted', intent.id);
      if (destinationE164 !== intent.destinationE164)
        return this.refuse('modified_destination', intent.id);
      if (!intent.callerIdId) return this.refuse('missing_caller_id', intent.id);
      callerId = await this.prisma.signalwireCallerId.findUnique({
        where: { id: intent.callerIdId },
      });
      if (
        !callerId ||
        !callerId.active ||
        callerId.userId !== intent.userId ||
        !callerId.gatewayName ||
        !callerId.verifiedAt ||
        callerId.e164 !== intent.callerIdE164
      ) {
        return this.refuse('caller_id_not_authorized', intent.id);
      }
      const suppressed =
        (await this.prisma.signalwireSuppression.findUnique({
          where: { e164: destinationE164 },
        })) ||
        (env.honorSharedDnc
          ? await this.prisma.doNotCallNumber.findUnique({
              where: { e164: destinationE164 },
              select: { e164: true },
            })
          : null);
      if (suppressed) return this.refuse('suppressed', intent.id);
    }

    // Idempotent re-lookup for the same switch call.
    if (intent.consumedAt) {
      if (intent.consumedByCallUuid === fsCallUuid)
        return this.authorized(intent.id, fsCallUuid, callerId, destinationE164);
      return this.refuse('intent_reused', intent.id);
    }
    if (intent.expiresAt.getTime() <= Date.now()) return this.refuse('intent_expired', intent.id);

    const consumed = await this.prisma.signalwireCallIntent.updateMany({
      where: { id: intent.id, consumedAt: null, expiresAt: { gt: new Date() } },
      data: { consumedAt: new Date(), consumedByCallUuid: fsCallUuid },
    });
    if (consumed.count !== 1) {
      const again = await this.prisma.signalwireCallIntent.findUnique({ where: { id: intent.id } });
      if (again?.consumedByCallUuid === fsCallUuid)
        return this.authorized(intent.id, fsCallUuid, callerId, destinationE164);
      return this.refuse('intent_race_lost', intent.id);
    }

    const now = new Date();
    await this.prisma.signalwireCall.upsert({
      where: { fsCallUuid },
      create: {
        fsCallUuid,
        intentId: intent.id,
        userId: intent.userId,
        deviceId: intent.deviceId,
        direction: 'OUTBOUND',
        status: 'AUTHORIZED',
        statusRank: 1,
        statusSource: 'API',
        fromE164: callerId?.e164 ?? null,
        toE164: destinationE164,
        callerIdE164: callerId?.e164 ?? null,
        destinationE164,
        gatewayName: callerId?.gatewayName ?? null,
        authorizedAt: now,
        startedAt: now,
        reconciliationStatus: intent.kind === 'echo' ? 'NOT_APPLICABLE' : 'PENDING',
      },
      update: {},
    });
    await this.status.mark(
      'dialplan',
      'pass',
      `Last call authorized at the switch (${intent.kind}).`,
    );
    await this.audit.log({
      userId: intent.userId,
      action: 'signalwire.switch_authorized',
      entityType: 'SignalwireCallIntent',
      entityId: intent.id,
      metadata: { kind: intent.kind, destination: maskSignalwireNumber(destinationE164) },
    });
    return this.authorized(intent.id, fsCallUuid, callerId, destinationE164);
  }

  private async authorized(
    intentId: string,
    fsCallUuid: string,
    callerId: SignalwireCallerId | null,
    destinationE164: string | null,
  ): Promise<SignalwireSwitchDecision> {
    const call = await this.prisma.signalwireCall.findUnique({ where: { fsCallUuid } });
    const intent = await this.prisma.signalwireCallIntent.findUnique({ where: { id: intentId } });
    if (!call || !intent) return this.refuse('call_row_missing', intentId);
    return {
      ok: true,
      kind: intent.kind === 'echo' ? 'echo' : 'pstn',
      callId: call.id,
      intentId,
      deviceId: intent.deviceId,
      destinationE164,
      callerIdE164: callerId?.e164 ?? null,
      gatewayName: callerId?.gatewayName ?? null,
      maxCallSeconds: this.config.env.maxCallSeconds,
    };
  }

  private async refuse(reason: string, intentId?: string): Promise<SignalwireSwitchDecision> {
    if (intentId && UUID.test(intentId)) {
      await this.prisma.signalwireCallIntent
        .updateMany({ where: { id: intentId, consumedAt: null }, data: { rejectedReason: reason } })
        .catch(() => undefined);
    }
    await this.audit.log({ action: 'signalwire.switch_refused', metadata: { reason } });
    await this.status.mark('dialplan', 'warn', `Last switch lookup refused: ${reason}.`);
    this.logger.warn(`Switch call refused: ${reason}`);
    return { ok: false, reason };
  }
}
