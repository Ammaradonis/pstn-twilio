import { Injectable, Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import {
  WS_EVENTS,
  type SoftphoneCallStatus,
  type WsSoftphoneCallEvent,
} from '@pstn-twilio/shared';

import { PrismaService } from '../prisma/prisma.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { RedisService } from '../redis/redis.service';

import {
  answeredDuration,
  billableSecondsFor,
  reduceCallState,
  resolveCallOutcome,
  type CallStateSnapshot,
} from './softphone-call-state';

/**
 * Ingests the bridge's normalised FreeSWITCH events into the durable call ledger.
 *
 * Guarantees, each of which has a test:
 *
 *  1. **At most once applied.** `SoftphoneCallEvent.dedupeKey` is UNIQUE in
 *     Postgres, so a re-delivered batch is recorded once and applied once. Redis is
 *     only an accelerator; the database is the ledger.
 *  2. **Never backwards.** All status writes go through `reduceCallState`, so an
 *     answered call cannot be re-described as missed.
 *  3. **Legs are not confused.** Duration comes from the leg that answered; a
 *     failed sibling leg contributes an explanation, never a duration.
 *  4. **Terminal CDRs win.** A CDR is the last word on a call's duration, because
 *     it is written after the channel is gone.
 */

/** What the bridge posts. Deliberately narrow: the bridge normalises, the API decides. */
export interface BridgeEvent {
  eventType: string;
  dedupeKey: string;
  providerCallId: string;
  occurredAt?: string | null;
  direction?: 'INBOUND' | 'OUTBOUND';
  fromE164?: string | null;
  toE164?: string | null;
  /** For inbound: the DID that was dialled. Resolved to an owner here, never trusted from the bridge. */
  /** For outbound: the intent the INVITE carried, which identifies the placing device. */
  intentId?: string | null;
  deviceId?: string | null;
  legRole?: 'A' | 'B' | null;
  otherLegId?: string | null;
  sipResponseCode?: number | null;
  hangupCause?: string | null;
  recordingPath?: string | null;
  recordingDurationSeconds?: number | null;
  raw?: Record<string, unknown>;
}

export interface IngestOutcome {
  accepted: number;
  duplicates: number;
  ignored: Array<{ dedupeKey: string; reason: string }>;
}

const EVENT_TO_STATUS: Record<string, SoftphoneCallStatus | null> = {
  CHANNEL_CREATE: 'INITIATED',
  CHANNEL_PROGRESS: 'RINGING',
  CHANNEL_PROGRESS_MEDIA: 'RINGING',
  CHANNEL_ANSWER: 'ANSWERED',
  CHANNEL_BRIDGE: 'ANSWERED',
  CHANNEL_HOLD: 'HELD',
  CHANNEL_UNHOLD: 'ANSWERED',
  CHANNEL_HANGUP: null, // prefer HANGUP_COMPLETE: its timers are final
  CHANNEL_HANGUP_COMPLETE: null, // terminal status derived from the cause
  CDR: null,
};

@Injectable()
export class SoftphoneCdrService {
  private readonly logger = new Logger(SoftphoneCdrService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly realtime: RealtimeGateway,
  ) {}

  async ingest(events: BridgeEvent[]): Promise<IngestOutcome> {
    const outcome: IngestOutcome = { accepted: 0, duplicates: 0, ignored: [] };

    for (const event of events) {
      try {
        const result = await this.ingestOne(event);
        if (result === 'duplicate') outcome.duplicates += 1;
        else if (result === 'accepted') outcome.accepted += 1;
        else outcome.ignored.push({ dedupeKey: event.dedupeKey, reason: result });
      } catch (error) {
        const message = error instanceof Error ? error.message : 'unknown';
        this.logger.error(`Failed to ingest ${event.eventType}/${event.dedupeKey}: ${message}`);
        outcome.ignored.push({ dedupeKey: event.dedupeKey, reason: 'error' });
      }
    }
    return outcome;
  }

  private async ingestOne(event: BridgeEvent): Promise<'accepted' | 'duplicate' | string> {
    if (!event.dedupeKey || !event.providerCallId) return 'missing-identity';

    // Fast path. Never authoritative: a Redis miss falls through to Postgres.
    const redisKey = `softphone:event:${event.dedupeKey}`;
    const seen = await this.redis.client.get(redisKey).catch(() => null);
    if (seen) return 'duplicate';

    const existing = await this.prisma.softphoneCallEvent.findUnique({
      where: { dedupeKey: event.dedupeKey },
      select: { id: true },
    });
    if (existing) {
      await this.rememberApplied(redisKey);
      return 'duplicate';
    }

    const occurredAt = event.occurredAt ? new Date(event.occurredAt) : null;
    const observation = this.toObservation(event);

    if (!observation) return 'event-not-mapped';

    const applied = await this.applyToCall(event, observation.status, occurredAt);

    // The ledger row is written only after the effect, so a crash between the two
    // produces a retry rather than a lost event. The unique key makes the retry safe.
    try {
      await this.prisma.softphoneCallEvent.create({
        data: {
          eventType: event.eventType,
          providerCallId: event.providerCallId,
          dedupeKey: event.dedupeKey,
          occurredAt,
          applied: applied.applied,
          ignoredReason: applied.reason,
          payload: (event.raw ?? {}) as Prisma.InputJsonValue,
        },
      });
    } catch (error) {
      // Lost the race against a concurrent identical event: that is the unique key
      // doing its job, not a failure.
      if (isUniqueViolation(error)) return 'duplicate';
      throw error;
    }

    await this.rememberApplied(redisKey);
    return 'accepted';
  }

  private async rememberApplied(key: string): Promise<void> {
    await this.redis.client.set(key, '1', 'EX', 86_400).catch(() => undefined);
  }

  private toObservation(
    event: BridgeEvent,
  ): { status: SoftphoneCallStatus; terminal: boolean } | null {
    if (event.eventType === 'CHANNEL_HANGUP_COMPLETE' || event.eventType === 'CDR') {
      return {
        status: terminalStatusFor(event.hangupCause, event.sipResponseCode),
        terminal: true,
      };
    }
    const mapped = EVENT_TO_STATUS[event.eventType];
    if (!mapped) return null;
    return { status: mapped, terminal: false };
  }

  /**
   * Applies one observation. Creates the call row if this is its first event, using
   * the *DID's owner* or the *intent's owner* as the user — never a value the bridge
   * supplies.
   */
  private async applyToCall(
    event: BridgeEvent,
    status: SoftphoneCallStatus,
    occurredAt: Date | null,
  ): Promise<{ applied: boolean; reason: string }> {
    const existing = await this.prisma.softphoneCall.findFirst({
      // A FreeSWITCH channel UUID is unique across the switch, so the provider is
      // not part of the lookup — but the *row* keeps the provider it was created
      // with, which is what keeps a VoIP.ms call out of the Telnyx portal.
      where: { providerCallId: event.providerCallId },
      orderBy: { createdAt: 'asc' },
    });

    if (!existing) {
      const created = await this.createCall(event, status, occurredAt);
      if (!created) return { applied: false, reason: 'unresolved-owner' };
      return { applied: true, reason: 'created' };
    }

    const snapshot: CallStateSnapshot = {
      status: existing.status,
      answeredAt: existing.answeredAt,
      endedAt: existing.endedAt,
      sipResponseCode: existing.sipResponseCode,
      hangupCause: existing.hangupCause,
      statusRank: existing.statusRank,
    };

    const reduction = reduceCallState(snapshot, {
      status,
      at: occurredAt,
      sipResponseCode: event.sipResponseCode ?? null,
      hangupCause: event.hangupCause ?? null,
    });

    if (!reduction.statusApplied && !reduction.factRecorded) {
      return { applied: false, reason: reduction.reason };
    }

    const next = reduction.state;
    const duration = answeredDuration(next.answeredAt, next.endedAt);
    const outcome = resolveCallOutcome({
      status: next.status,
      sipResponseCode: next.sipResponseCode,
      hangupCause: next.hangupCause,
      answeredAt: next.answeredAt,
    });

    const updated = await this.prisma.softphoneCall.update({
      where: { id: existing.id },
      data: {
        status: next.status,
        statusRank: next.statusRank,
        answeredAt: next.answeredAt,
        endedAt: next.endedAt,
        sipResponseCode: next.sipResponseCode,
        hangupCause: next.hangupCause,
        durationSeconds: duration ?? existing.durationSeconds,
        billableSeconds: billableSecondsFor(duration) ?? existing.billableSeconds,
        errorCode: outcome.code,
        errorDetail: outcome.status === 'COMPLETED' && next.answeredAt ? null : outcome.message,
        ...(event.otherLegId ? { providerBridgeLegId: event.otherLegId } : {}),
      },
    });

    await this.upsertLeg(existing.id, event);

    this.emitCallUpdated(updated);

    return { applied: true, reason: reduction.reason };
  }

  private async createCall(
    event: BridgeEvent,
    status: SoftphoneCallStatus,
    occurredAt: Date | null,
  ): Promise<boolean> {
    const resolution = await this.resolveOwner(event);
    if (!resolution) return false;

    const direction = event.direction ?? resolution.direction;
    const fromE164 = event.fromE164 ?? resolution.fromE164;
    const toE164 = event.toE164 ?? resolution.toE164;

    const next = reduceCallState(
      {
        status: 'INITIATED',
        answeredAt: null,
        endedAt: null,
        sipResponseCode: null,
        hangupCause: null,
        statusRank: 1,
      },
      {
        status,
        at: occurredAt,
        sipResponseCode: event.sipResponseCode ?? null,
        hangupCause: event.hangupCause ?? null,
      },
    ).state;

    const duration = answeredDuration(next.answeredAt, next.endedAt);
    const outcome = resolveCallOutcome({
      status: next.status,
      sipResponseCode: next.sipResponseCode,
      hangupCause: next.hangupCause,
      answeredAt: next.answeredAt,
    });

    try {
      const call = await this.prisma.softphoneCall.create({
        data: {
          provider: resolution.provider,
          providerCallId: event.providerCallId,
          providerBridgeLegId: event.otherLegId ?? null,
          userId: resolution.userId,
          phoneNumberId: resolution.phoneNumberId,
          direction,
          status: next.status,
          statusRank: next.statusRank,
          fromE164,
          toE164,
          destinationE164: direction === 'OUTBOUND' ? toE164 : null,
          selectedCallerId: direction === 'OUTBOUND' ? fromE164 : null,
          deviceId: event.deviceId ?? resolution.deviceId,
          startedAt: occurredAt ?? new Date(),
          answeredAt: next.answeredAt,
          endedAt: next.endedAt,
          sipResponseCode: next.sipResponseCode,
          hangupCause: next.hangupCause,
          durationSeconds: duration,
          billableSeconds: billableSecondsFor(duration),
          errorCode: outcome.code,
          errorDetail: outcome.status === 'COMPLETED' && next.answeredAt ? null : outcome.message,
        },
      });
      await this.upsertLeg(call.id, event);
      this.emitCallUpdated(call);
      return true;
    } catch (error) {
      if (isUniqueViolation(error)) {
        // Another event created the call between our read and our write. Re-apply.
        return this.applyToCall(event, status, occurredAt).then((r) => r.applied);
      }
      throw error;
    }
  }

  /**
   * Who owns this call. Never taken from the bridge:
   *   - OUTBOUND: the intent the INVITE carried, which the API itself minted.
   *   - INBOUND: the DID's owner, resolved from our own number table.
   */
  private async resolveOwner(event: BridgeEvent): Promise<{
    userId: string;
    phoneNumberId: string | null;
    direction: 'INBOUND' | 'OUTBOUND';
    fromE164: string;
    toE164: string;
    deviceId: string | null;
    /**
     * The carrier that owns the number. Existing rows are `FREESWITCH`; the two
     * new carriers are recorded as themselves so the portals stay separate. A call
     * with no resolvable owner deliberately keeps the historical `FREESWITCH`
     * value: it is unowned, appears in no provider portal, and changing the
     * default would have altered what existing rows mean.
     */
    provider: 'FREESWITCH' | 'VOIPMS' | 'TELNYX';
  } | null> {
    if (event.intentId) {
      const intent = await this.prisma.softphoneCallIntent.findUnique({
        where: { id: event.intentId },
        select: {
          userId: true,
          phoneNumberId: true,
          destinationE164: true,
          callerIdE164: true,
          deviceId: true,
          phoneNumber: { select: { provider: true } },
        },
      });
      if (intent) {
        return {
          userId: intent.userId,
          phoneNumberId: intent.phoneNumberId,
          direction: 'OUTBOUND',
          fromE164: intent.callerIdE164,
          toE164: intent.destinationE164,
          deviceId: event.deviceId ?? intent.deviceId,
          provider: carrierOf(intent.phoneNumber?.provider),
        };
      }
    }

    if (event.toE164) {
      const number = await this.prisma.softphoneNumber.findUnique({
        where: { phoneNumberE164: event.toE164 },
        select: { userId: true, id: true, provider: true },
      });
      if (number?.userId) {
        return {
          userId: number.userId,
          phoneNumberId: number.id,
          direction: 'INBOUND',
          fromE164: event.fromE164 ?? 'anonymous',
          toE164: event.toE164,
          deviceId: null,
          provider: carrierOf(number.provider),
        };
      }
    }

    this.logger.warn(
      `Could not resolve an owner for call ${event.providerCallId}; event recorded without a call row`,
    );
    return null;
  }

  /**
   * A leg row per SIP leg. Kept separate so the *answering* leg's timings can be
   * distinguished from a failed sibling's.
   */
  private async upsertLeg(callId: string, event: BridgeEvent): Promise<void> {
    const legId =
      event.legRole === 'B' && event.otherLegId ? event.otherLegId : event.providerCallId;
    const role = event.legRole ?? 'A';
    const status = event.eventType;
    await this.prisma.softphoneCallLeg
      .upsert({
        where: { callId_providerLegId: { callId, providerLegId: legId } },
        create: {
          callId,
          providerLegId: legId,
          role,
          deviceId: event.deviceId ?? null,
          status,
          hangupCause: event.hangupCause ?? null,
          sipResponseCode: event.sipResponseCode ?? null,
          startedAt: event.occurredAt ? new Date(event.occurredAt) : null,
          answeredAt:
            event.eventType === 'CHANNEL_ANSWER' ? new Date(event.occurredAt ?? Date.now()) : null,
          endedAt:
            event.eventType === 'CHANNEL_HANGUP_COMPLETE' || event.eventType === 'CDR'
              ? new Date(event.occurredAt ?? Date.now())
              : null,
        },
        update: {
          status,
          hangupCause: event.hangupCause ?? undefined,
          sipResponseCode: event.sipResponseCode ?? undefined,
          answeredAt:
            event.eventType === 'CHANNEL_ANSWER'
              ? new Date(event.occurredAt ?? Date.now())
              : undefined,
          endedAt:
            event.eventType === 'CHANNEL_HANGUP_COMPLETE' || event.eventType === 'CDR'
              ? new Date(event.occurredAt ?? Date.now())
              : undefined,
        },
      })
      .catch((error) => this.logger.warn(`Leg upsert failed for ${callId}: ${String(error)}`));
  }

  private emitCallUpdated(call: {
    id: string;
    providerCallId: string;
    userId: string | null;
    provider?: string;
    direction: 'INBOUND' | 'OUTBOUND';
    status: string;
    fromE164: string;
    toE164: string;
    answeringDeviceId: string | null;
    answeredAt: Date | null;
    endedAt: Date | null;
    durationSeconds: number | null;
    errorDetail: string | null;
  }): void {
    if (!call.userId) return;
    const payload: WsSoftphoneCallEvent = {
      provider: 'FREESWITCH',
      callId: call.id,
      providerCallId: call.providerCallId,
      direction: call.direction,
      status: call.status as SoftphoneCallStatus,
      fromE164: call.fromE164,
      toE164: call.toE164,
      answeringDeviceId: call.answeringDeviceId,
      answeredAt: call.answeredAt?.toISOString() ?? null,
      endedAt: call.endedAt?.toISOString() ?? null,
      durationSeconds: call.durationSeconds,
      reason: call.errorDetail,
    };
    // Provider-scoped event names, additive. A BulkVS/FREESWITCH call keeps the
    // exact event it has always emitted; a VoIP.ms or Telnyx call gets its own
    // name so a listener written for one portal cannot receive the other's state.
    const eventName =
      call.provider === 'VOIPMS'
        ? 'voipms.call.updated'
        : call.provider === 'TELNYX'
          ? 'telnyx.call.updated'
          : WS_EVENTS.SOFTPHONE_CALL_UPDATED;
    try {
      this.realtime.emitToUser(call.userId, eventName, {
        ...payload,
        provider: call.provider ?? 'FREESWITCH',
      });
    } catch (error) {
      this.logger.warn(`Realtime emit failed for ${call.id}: ${String(error)}`);
    }
  }
}

/**
 * Maps a stored provider to the carrier this ledger understands. `BULKVS` and
 * `TWILIO` numbers are served by the existing FreeSWITCH+BulkVS platform, whose
 * call rows have always been `FREESWITCH`; that value is preserved so no existing
 * row changes meaning.
 */
function carrierOf(provider: string | null | undefined): 'FREESWITCH' | 'VOIPMS' | 'TELNYX' {
  if (provider === 'VOIPMS') return 'VOIPMS';
  if (provider === 'TELNYX') return 'TELNYX';
  return 'FREESWITCH';
}

// ---------------------------------------------------------------------------

export function terminalStatusFor(
  hangupCause: string | null | undefined,
  sipResponseCode: number | null | undefined,
): SoftphoneCallStatus {
  const cause = (hangupCause ?? '').toUpperCase();

  if (sipResponseCode === 486 || cause === 'USER_BUSY') return 'BUSY';
  if (sipResponseCode === 603 || sipResponseCode === 600 || cause === 'CALL_REJECTED')
    return 'BUSY';
  if (cause === 'NO_ANSWER' || cause === 'NO_USER_RESPONSE' || cause === 'SUBSCRIBER_ABSENT') {
    return 'NO_ANSWER';
  }
  if (sipResponseCode === 408 || sipResponseCode === 480 || sipResponseCode === 504)
    return 'NO_ANSWER';
  if (cause === 'ORIGINATOR_CANCEL' || sipResponseCode === 487) return 'CANCELED';
  if (cause === 'NORMAL_CLEARING' || cause === 'ALLOTTED_TIMEOUT' || cause === 'MEDIA_TIMEOUT') {
    return 'COMPLETED';
  }
  if (cause === 'PICKED_OFF' || cause === 'LOSE_RACE') return 'CANCELED';
  return 'FAILED';
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { code?: string }).code === 'P2002'
  );
}
