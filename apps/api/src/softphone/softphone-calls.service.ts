import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { SoftphoneCall } from '@prisma/client';
import type { SoftphoneCallDto, SoftphoneCallPageDto } from '@pstn-twilio/shared';
import { WS_EVENTS } from '@pstn-twilio/shared';

import { PrismaService } from '../prisma/prisma.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';

import { SoftphoneBridgeService } from './softphone-bridge.service';
import { resolveCallOutcome } from './softphone-call-state';

/**
 * Reading and controlling calls.
 *
 * Every control command goes through the durable bridge queue rather than being
 * attempted inline, so a control that cannot be delivered right now is retried
 * instead of being lost — a lost hangup is a call that keeps billing.
 */

const TERMINAL = ['COMPLETED', 'BUSY', 'FAILED', 'NO_ANSWER', 'CANCELED'] as const;

@Injectable()
export class SoftphoneCallsService {
  private readonly logger = new Logger(SoftphoneCallsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly bridge: SoftphoneBridgeService,
    private readonly realtime: RealtimeGateway,
  ) {}

  async list(
    userId: string,
    options: { cursor?: string; limit?: number; direction?: 'INBOUND' | 'OUTBOUND' } = {},
  ): Promise<SoftphoneCallPageDto> {
    const limit = Math.min(Math.max(options.limit ?? 25, 1), 100);
    const rows = await this.prisma.softphoneCall.findMany({
      where: {
        userId,
        ...(options.direction ? { direction: options.direction } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: limit + 1,
      ...(options.cursor ? { cursor: { id: options.cursor }, skip: 1 } : {}),
      include: {
        recordings: { select: { status: true, storedAt: true }, take: 1 },
      },
    });

    const hasMore = rows.length > limit;
    const items = rows.slice(0, limit).map((row) => toCallDto(row, row.recordings));
    return { items, nextCursor: hasMore ? (items[items.length - 1]?.id ?? null) : null };
  }

  async get(userId: string, callId: string): Promise<SoftphoneCallDto> {
    const row = await this.prisma.softphoneCall.findFirst({
      where: { id: callId, userId },
      include: { recordings: { select: { status: true, storedAt: true }, take: 1 } },
    });
    if (!row) throw new NotFoundException('Call not found.');
    return toCallDto(row, row.recordings);
  }

  /**
   * Hangs up. Enqueued rather than executed so it survives an API restart, and
   * bounded by an expiry so a stale command cannot kill a *later* call that
   * happened to reuse a UUID (which FreeSWITCH will not do, but the guard is cheap).
   */
  async hangup(userId: string, callId: string): Promise<{ queued: true }> {
    const call = await this.requireCall(userId, callId);
    if (TERMINAL.includes(call.status as (typeof TERMINAL)[number])) {
      // Idempotent: hanging up an already-finished call is a no-op, not an error.
      return { queued: true };
    }
    await this.bridge.enqueue({
      kind: 'hangup',
      providerCallId: call.providerCallId,
      payload: { userId, callId },
      ttlSeconds: 120,
    });
    return { queued: true };
  }

  async hold(userId: string, callId: string, onHold: boolean): Promise<{ queued: true }> {
    const call = await this.requireCall(userId, callId);
    if (call.status !== 'ANSWERED' && call.status !== 'HELD') {
      throw new BadRequestException('Only an answered call can be put on hold.');
    }
    await this.bridge.enqueue({
      kind: onHold ? 'hold' : 'unhold',
      providerCallId: call.providerCallId,
      payload: { userId, callId },
      ttlSeconds: 120,
    });
    return { queued: true };
  }

  async sendDtmf(userId: string, callId: string, digits: string): Promise<{ queued: true }> {
    const call = await this.requireCall(userId, callId);
    if (call.status !== 'ANSWERED' && call.status !== 'HELD') {
      throw new BadRequestException('Keypad tones can only be sent on a connected call.');
    }
    // Only RFC 4733-representable tones. `w` is a pause of one second, which the
    // Twilio dial plan also allows; anything else is refused rather than silently
    // dropped, so an IVR that ignores a key cannot be blamed on the network.
    const cleaned = digits.replace(/\s+/g, '');
    if (!/^[0-9*#A-Dw]{1,32}$/.test(cleaned)) {
      throw new BadRequestException('Only 0-9, *, #, A-D and w (pause) can be sent.');
    }
    await this.bridge.enqueue({
      kind: 'dtmf',
      providerCallId: call.providerCallId,
      payload: { userId, callId, digits: cleaned },
      ttlSeconds: 60,
    });
    return { queued: true };
  }

  /**
   * Answers a ringing inbound call from a specific device.
   *
   * The claim is a single conditional UPDATE, so the database arbitrates a
   * simultaneous answer: the loser updates zero rows, gets `claimed: false`, and
   * does not bridge. That is the whole first-answer-wins mechanism.
   */
  async claimInbound(
    userId: string,
    callId: string,
    deviceId: string,
  ): Promise<{ claimed: boolean; answeringDeviceId: string | null }> {
    const call = await this.prisma.softphoneCall.findFirst({
      where: { id: callId, userId },
      select: { id: true, status: true, direction: true, answeringDeviceId: true },
    });
    if (!call) throw new NotFoundException('Call not found.');
    if (call.direction !== 'INBOUND') throw new BadRequestException('That call is not incoming.');
    if (call.answeringDeviceId) {
      return {
        claimed: call.answeringDeviceId === deviceId,
        answeringDeviceId: call.answeringDeviceId,
      };
    }

    const now = new Date();
    const updated = await this.prisma.softphoneCall.updateMany({
      where: { id: callId, answeringDeviceId: null, answeredAt: null },
      data: {
        answeringDeviceId: deviceId,
        deviceId,
        answeredAt: now,
        status: 'ANSWERED',
        statusRank: 3,
        handledBy: `app:${deviceId}`,
      },
    });

    if (updated.count === 0) {
      const current = await this.prisma.softphoneCall.findUnique({
        where: { id: callId },
        select: { answeringDeviceId: true },
      });
      return { claimed: false, answeringDeviceId: current?.answeringDeviceId ?? null };
    }

    // Tell every other device, and kill the other ringing legs so the caller's
    // leg survives and no second bridge can form.
    this.realtime.emitToUser(userId, WS_EVENTS.SOFTPHONE_CALL_UPDATED, {
      provider: 'FREESWITCH',
      callId,
      providerCallId: '',
      direction: 'INBOUND',
      status: 'ANSWERED',
      fromE164: '',
      toE164: '',
      answeringDeviceId: deviceId,
      answeredAt: now.toISOString(),
    });

    await this.bridge
      .enqueue({
        kind: 'cancel_other_legs',
        providerCallId: (await this.requireCallById(callId)).providerCallId,
        payload: { userId, callId, keepDeviceId: deviceId },
        ttlSeconds: 60,
      })
      .catch((error) => {
        this.logger.warn(`Could not enqueue leg cancellation for ${callId}: ${String(error)}`);
      });

    return { claimed: true, answeringDeviceId: deviceId };
  }

  async declineInbound(
    userId: string,
    callId: string,
    deviceId: string,
  ): Promise<{ declined: true }> {
    const call = await this.requireCall(userId, callId);
    if (call.direction !== 'INBOUND') throw new BadRequestException('That call is not incoming.');
    if (call.answeredAt) throw new BadRequestException('That call has already been answered.');

    await this.bridge.enqueue({
      kind: 'decline',
      providerCallId: call.providerCallId,
      payload: { userId, callId, deviceId },
      ttlSeconds: 60,
    });
    return { declined: true };
  }

  private async requireCall(userId: string, callId: string) {
    const call = await this.prisma.softphoneCall.findFirst({ where: { id: callId, userId } });
    if (!call) throw new NotFoundException('Call not found.');
    return call;
  }

  private async requireCallById(callId: string) {
    const call = await this.prisma.softphoneCall.findUnique({ where: { id: callId } });
    if (!call) throw new NotFoundException('Call not found.');
    return call;
  }
}

// ---------------------------------------------------------------------------

const DEFAULT_BILLING_INCREMENT_SECONDS = 6;

export function toCallDto(
  row: SoftphoneCall,
  recordings: Array<{ status: string; storedAt: Date | null }> = [],
): SoftphoneCallDto {
  const outcome = resolveCallOutcome({
    status: row.status,
    sipResponseCode: row.sipResponseCode,
    hangupCause: row.hangupCause,
    answeredAt: row.answeredAt,
  });
  const recording = recordings[0];
  const duration =
    row.durationSeconds ??
    (row.answeredAt && row.endedAt
      ? Math.max(0, Math.round((row.endedAt.getTime() - row.answeredAt.getTime()) / 1000))
      : null);

  return {
    id: row.id,
    provider: 'FREESWITCH',
    providerCallId: row.providerCallId,
    direction: row.direction,
    status: row.status,
    fromE164: row.fromE164,
    toE164: row.toE164,
    destinationE164: row.destinationE164,
    selectedCallerId: row.selectedCallerId,
    deviceId: row.deviceId,
    answeringDeviceId: row.answeringDeviceId,
    handledBy: row.handledBy,
    hangupCause: row.hangupCause,
    sipResponseCode: row.sipResponseCode,
    errorDetail: row.errorDetail,
    durationSeconds: duration,
    billableSeconds:
      row.billableSeconds ??
      (duration === null
        ? null
        : duration === 0
          ? 0
          : Math.ceil(duration / DEFAULT_BILLING_INCREMENT_SECONDS) *
            DEFAULT_BILLING_INCREMENT_SECONDS),
    startedAt: row.startedAt?.toISOString() ?? null,
    answeredAt: row.answeredAt?.toISOString() ?? null,
    endedAt: row.endedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    phoneNumberId: row.phoneNumberId,
    hasRecording: Boolean(recording),
    recordingReady: recording?.status === 'COMPLETED' && recording.storedAt !== null,
    outcomeNotice: row.status === 'COMPLETED' && row.answeredAt ? null : outcome.message,
  };
}
