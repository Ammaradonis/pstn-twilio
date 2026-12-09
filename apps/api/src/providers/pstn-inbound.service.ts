import { Injectable, Logger } from '@nestjs/common';
import { WS_EVENTS, type PstnProvider, type WsPstnInboundCallEvent } from '@pstn-twilio/shared';

import { PrismaService } from '../prisma/prisma.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';

import { inboundExtensionXml, type InboundAuthorization } from './pstn-dialplan.xml';
import { PstnNumbersService } from './pstn-numbers.service';
import { PstnConfig } from './pstn.config';

/**
 * Inbound authorization for the two new carriers.
 *
 * This is the only place that decides whether a carrier INVITE becomes a ringing
 * browser, and it answers three questions in order:
 *
 *   1. **Do we own this DID, on this provider?** The lookup is by
 *      `(phoneNumberE164, provider)`, so a Telnyx number dialled through the VoIP.ms
 *      profile is *not* owned by VoIP.ms and is refused.
 *   2. **Does it have an owner and at least one live device?** Registrations are
 *      read from the existing credential table, which the directory binding also
 *      uses — one source of truth, so a revoked device cannot be rung.
 *   3. **What is the durable record?** The call row is created *before* the ring, so
 *      a decline, a no-answer or an answer all mutate a call that already exists.
 *      That is what makes "declined" distinguishable from "missed" afterwards.
 *
 * Every refusal returns a reason. The switch then falls back to its static
 * dialplan, which rejects the call — so an unknown DID is rejected *before* any
 * browser rings rather than after.
 */

export type InboundRefusal =
  | 'unknown-did'
  | 'inbound-disabled'
  | 'unowned-number'
  | 'no-registered-device'
  | 'provider-disabled'
  | 'number-inactive';

export type InboundDecision =
  | { ok: true; xml: string; callId: string }
  | { ok: false; reason: InboundRefusal };

@Injectable()
export class PstnInboundService {
  private readonly logger = new Logger(PstnInboundService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly numbers: PstnNumbersService,
    private readonly config: PstnConfig,
    private readonly realtime: RealtimeGateway,
  ) {}

  async authorize(input: {
    provider: PstnProvider;
    calledNumber: string;
    callerNumber: string;
    providerCallId: string;
    domain: string;
  }): Promise<InboundDecision> {
    if (!this.config.enabled(input.provider)) {
      return { ok: false, reason: 'provider-disabled' };
    }

    const called = normalizeE164(input.calledNumber);
    if (!called) return { ok: false, reason: 'unknown-did' };

    const number = await this.numbers.findByE164(input.provider, called);
    if (!number) {
      this.logger.warn(
        `Inbound ${input.provider} call for ${called} refused: not a number on this account`,
      );
      return { ok: false, reason: 'unknown-did' };
    }
    if (!number.active) return { ok: false, reason: 'number-inactive' };
    if (!number.inboundEnabled) return { ok: false, reason: 'inbound-disabled' };
    if (!number.userId) return { ok: false, reason: 'unowned-number' };

    const devices = await this.liveDevices(number.userId);
    if (devices.length === 0) {
      // Recorded as a missed call rather than silently dropped: the caller hears
      // nothing useful either way, but the owner's history is accurate.
      await this.recordCall({
        provider: input.provider,
        providerCallId: input.providerCallId,
        userId: number.userId,
        phoneNumberId: number.id,
        fromE164: input.callerNumber,
        toE164: called,
        status: 'NO_ANSWER',
      }).catch(() => undefined);
      return { ok: false, reason: 'no-registered-device' };
    }

    const call = await this.recordCall({
      provider: input.provider,
      providerCallId: input.providerCallId,
      userId: number.userId,
      phoneNumberId: number.id,
      fromE164: input.callerNumber,
      toE164: called,
      status: 'RINGING',
    });

    const authorization: InboundAuthorization = {
      provider: input.provider,
      callId: call?.id ?? input.providerCallId,
      providerCallId: input.providerCallId,
      callerIdE164: input.callerNumber,
      calledDidE164: called,
      sipUsernames: devices.map((device) => device.username),
      domain: input.domain,
      ringSeconds: this.config.inboundRingSeconds,
      maxCallMinutes: Math.ceil(this.config.maxCallSeconds / 60),
      record: false,
    };

    const xml = inboundExtensionXml(authorization);
    if (!xml) {
      this.logger.error(
        `Inbound ${input.provider} call for ${called} produced an unsafe dialplan; refusing`,
      );
      return { ok: false, reason: 'unknown-did' };
    }

    if (call && number.userId) {
      const event: WsPstnInboundCallEvent = {
        provider: input.provider,
        callId: call.id,
        providerCallId: input.providerCallId,
        fromE164: input.callerNumber,
        toE164: called,
        at: new Date().toISOString(),
      };
      try {
        this.realtime.emitToUser(
          number.userId,
          input.provider === 'VOIPMS'
            ? WS_EVENTS.VOIPMS_CALL_INBOUND
            : WS_EVENTS.TELNYX_CALL_INBOUND,
          event,
        );
      } catch (error) {
        this.logger.warn(`Inbound realtime emit failed: ${String(error)}`);
      }
    }

    this.logger.log(
      `Inbound ${input.provider} call for ${called} authorized to ${devices.length} device(s)`,
    );
    return { ok: true, xml, callId: call?.id ?? input.providerCallId };
  }

  /**
   * Every device that may ring: a live credential on a device that has not been
   * revoked. Ordering by `lastUsedAt` puts the most recently used device first,
   * which only affects the order the SIP INVITEs are sent in.
   */
  private async liveDevices(
    userId: string,
  ): Promise<Array<{ username: string; deviceId: string }>> {
    const now = new Date();
    const credentials = await this.prisma.softphoneCredential.findMany({
      where: {
        userId,
        revokedAt: null,
        expiresAt: { gt: now },
        device: { revokedAt: null },
      },
      orderBy: [{ lastUsedAt: 'desc' }, { createdAt: 'desc' }],
      take: 16,
      select: { username: true, deviceId: true },
    });
    return credentials;
  }

  private async recordCall(input: {
    provider: PstnProvider;
    providerCallId: string;
    userId: string;
    phoneNumberId: string;
    fromE164: string;
    toE164: string;
    status: 'RINGING' | 'NO_ANSWER';
  }) {
    const answered = input.status === 'RINGING';
    const rank = answered ? 2 : 4;
    try {
      return await this.prisma.softphoneCall.upsert({
        where: {
          provider_providerCallId: {
            provider: input.provider,
            providerCallId: input.providerCallId,
          },
        },
        create: {
          provider: input.provider,
          providerCallId: input.providerCallId,
          userId: input.userId,
          phoneNumberId: input.phoneNumberId,
          direction: 'INBOUND',
          status: input.status,
          statusRank: rank,
          fromE164: input.fromE164,
          toE164: input.toE164,
          startedAt: new Date(),
          ...(answered ? {} : { endedAt: new Date(), durationSeconds: 0, billableSeconds: 0 }),
        },
        // A repeated dialplan lookup for the same channel must not rewrite a call
        // that has already progressed, hence the guarded update.
        update: {},
      });
    } catch (error) {
      this.logger.warn(`Could not record inbound call ${input.providerCallId}: ${String(error)}`);
      return null;
    }
  }
}

/** E.164 for a dialled DID, or null. Accepts `+1…`, `1…` and a bare 10-digit NANPA number. */
export function normalizeE164(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const digits = raw.replace(/[^\d]/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  if (digits.length >= 8 && digits.length <= 15) return `+${digits}`;
  return null;
}
