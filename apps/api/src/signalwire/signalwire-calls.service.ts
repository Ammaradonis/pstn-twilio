import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, type SignalwireCall } from '@prisma/client';
import {
  decideSignalwireTransition,
  describeSignalwireOutcome,
  isSignalwireTerminal,
  SIGNALWIRE_STATUS_RANK,
  signalwireStatusFromCdr,
  type SignalwireCallDto,
  type SignalwireCallPageDto,
  type SignalwireCallStatus,
  type SignalwireDeviceCallReport,
  type SignalwireEventName,
  type SignalwireEventSource,
  type SignalwireMediaSummary,
} from '@pstn-twilio/shared';

import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';

import { SignalwireAuditService } from './signalwire-audit.service';
import type { SignalwireParsedCdr } from './signalwire-cdr';
import type { SignalwirePrincipal } from './signalwire-identity.service';
import { SignalwireRealtime } from './signalwire-realtime';
import { SignalwireStatusService } from './signalwire-status.service';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function toSignalwireCallDto(call: SignalwireCall): SignalwireCallDto {
  const terminal = isSignalwireTerminal(call.status as SignalwireCallStatus);
  return {
    id: call.id,
    provider: 'SIGNALWIRE',
    direction: call.direction,
    status: call.status as SignalwireCallStatus,
    statusSource: call.statusSource as SignalwireEventSource,
    fromE164: call.fromE164,
    toE164: call.toE164,
    callerIdE164: call.callerIdE164,
    destinationE164: call.destinationE164,
    deviceId: call.deviceId,
    createdAt: call.createdAt.toISOString(),
    startedAt: call.startedAt?.toISOString() ?? null,
    answeredAt: call.answeredAt?.toISOString() ?? null,
    endedAt: call.endedAt?.toISOString() ?? null,
    durationSeconds: call.durationSeconds,
    billableSeconds: call.billableSeconds,
    hangupCause: call.hangupCause,
    sipResponseCode: call.sipResponseCode,
    outcome: terminal
      ? describeSignalwireOutcome({
          sipCode: call.sipResponseCode,
          reasonPhrase: call.sipReason,
          hangupCause: call.hangupCause,
          answered: call.answeredAt != null,
        })
      : null,
    codecBrowser: call.codecBrowser,
    codecCarrier: call.codecCarrier,
    providerCost: call.providerCost ? call.providerCost.toString() : null,
    providerCurrency: call.providerCurrency,
    reconciliationStatus: call.reconciliationStatus,
  };
}

const EVENT_FOR_STATUS: Partial<Record<SignalwireCallStatus, SignalwireEventName>> = {
  INITIATED: 'signalwire.call.initiated',
  RINGING: 'signalwire.call.ringing',
  EARLY_MEDIA: 'signalwire.call.ringing',
  IN_PROGRESS: 'signalwire.call.answered',
  COMPLETED: 'signalwire.call.ended',
  BUSY: 'signalwire.call.ended',
  NO_ANSWER: 'signalwire.call.ended',
  CANCELED: 'signalwire.call.ended',
  REJECTED: 'signalwire.call.failed',
  FAILED: 'signalwire.call.failed',
};

export interface SignalwireEventRecord {
  dedupeKey: string;
  source: SignalwireEventSource;
  eventType: string;
  callId?: string | null;
  fsCallUuid?: string | null;
  occurredAt?: Date | null;
  payload: Record<string, unknown>;
}

/**
 * The call ledger and its state machine.
 *
 * Idempotency is two-layered, with Postgres as the authority:
 *   1. Redis `signalwire:evt:<dedupeKey>`: a fast "already processed" hint, written only
 *      AFTER the work succeeded, so a failure can never suppress a legitimate retry.
 *   2. `signalwire_call_events.dedupe_key UNIQUE`: the durable ledger. A Redis outage
 *      only costs one extra query; it can never duplicate a call or an event.
 *
 * Status changes are compare-and-set on (status, statusSource), so two concurrent events
 * cannot both win, and a loser re-reads and re-decides.
 */
@Injectable()
export class SignalwireCallsService {
  private readonly logger = new Logger(SignalwireCallsService.name);

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(RedisService) private readonly redis: RedisService,
    @Inject(SignalwireRealtime) private readonly realtime: SignalwireRealtime,
    @Inject(SignalwireAuditService) private readonly audit: SignalwireAuditService,
    @Inject(SignalwireStatusService) private readonly status: SignalwireStatusService,
  ) {}

  // -------------------------------------------------------------------------
  // Event ledger
  // -------------------------------------------------------------------------

  /** Records an event once. Returns null when it was already recorded. */
  async recordEvent(event: SignalwireEventRecord): Promise<{ id: string } | null> {
    const redisKey = `signalwire:evt:${event.dedupeKey}`;
    try {
      if (await this.redis.client.get(redisKey)) return null;
    } catch {
      // Redis is an accelerator only; fall through to the durable check.
    }
    try {
      const row = await this.prisma.signalwireCallEvent.create({
        data: {
          dedupeKey: event.dedupeKey.slice(0, 300),
          source: event.source,
          eventType: event.eventType,
          callId: event.callId ?? null,
          fsCallUuid: event.fsCallUuid ?? null,
          occurredAt: event.occurredAt ?? null,
          payload: event.payload as Prisma.InputJsonValue,
        },
        select: { id: true },
      });
      return row;
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        await this.markProcessed(redisKey);
        return null;
      }
      throw error;
    }
  }

  private async finishEvent(
    eventId: string,
    dedupeKey: string,
    applied: boolean,
    ignoredReason?: string,
  ): Promise<void> {
    await this.prisma.signalwireCallEvent
      .update({ where: { id: eventId }, data: { applied, ignoredReason: ignoredReason ?? null } })
      .catch(() => undefined);
    await this.markProcessed(`signalwire:evt:${dedupeKey}`);
  }

  private async markProcessed(redisKey: string): Promise<void> {
    try {
      await this.redis.client.set(redisKey, '1', 'EX', 86_400);
    } catch {
      // Postgres already holds the durable record.
    }
  }

  // -------------------------------------------------------------------------
  // State machine
  // -------------------------------------------------------------------------

  /**
   * Applies one status change with compare-and-set. `fields` are written only when the
   * transition applies; descriptive fields that do not depend on the transition should be
   * written with `updateFacts`.
   */
  async transition(
    callId: string,
    next: SignalwireCallStatus,
    source: SignalwireEventSource,
    fields: Prisma.SignalwireCallUpdateManyMutationInput = {},
    at: Date = new Date(),
  ): Promise<{ applied: boolean; reason?: string; call: SignalwireCall | null }> {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const call = await this.prisma.signalwireCall.findUnique({ where: { id: callId } });
      if (!call) return { applied: false, reason: 'unknown_call', call: null };
      const decision = decideSignalwireTransition(
        {
          status: call.status as SignalwireCallStatus,
          statusSource: call.statusSource as SignalwireEventSource,
          answeredAt: call.answeredAt,
        },
        next,
        source,
      );
      if (!decision.apply) return { applied: false, reason: decision.reason, call };
      const data: Prisma.SignalwireCallUpdateManyMutationInput = {
        ...fields,
        status: decision.status,
        statusRank: SIGNALWIRE_STATUS_RANK[decision.status],
        statusSource: source,
      };
      if (decision.setsAnsweredAt && !call.answeredAt) data.answeredAt = at;
      if (decision.setsEndedAt && !call.endedAt) data.endedAt = at;
      if (decision.status === 'RINGING' && !call.ringingAt) data.ringingAt = at;
      if (decision.status === 'EARLY_MEDIA' && !call.earlyMediaAt) data.earlyMediaAt = at;
      const result = await this.prisma.signalwireCall.updateMany({
        where: { id: call.id, status: call.status, statusSource: call.statusSource },
        data,
      });
      if (result.count === 1) {
        const updated = await this.prisma.signalwireCall.findUnique({ where: { id: call.id } });
        if (updated) this.emitCall(updated, decision.status);
        return { applied: true, call: updated };
      }
      // Lost a race: re-read and decide again.
    }
    return { applied: false, reason: 'contention', call: null };
  }

  private async updateFacts(callId: string, data: Prisma.SignalwireCallUpdateInput): Promise<void> {
    await this.prisma.signalwireCall
      .update({ where: { id: callId }, data })
      .catch((error: unknown) => {
        this.logger.warn(
          `Call fact update failed: ${error instanceof Error ? error.message : 'unknown'}`,
        );
      });
  }

  private emitCall(call: SignalwireCall, status: SignalwireCallStatus): void {
    const dto = toSignalwireCallDto(call);
    const specific = EVENT_FOR_STATUS[status];
    if (specific) this.realtime.toUser(call.userId, specific, { call: dto });
    this.realtime.toUser(call.userId, 'signalwire.call.updated', { call: dto });
  }

  // -------------------------------------------------------------------------
  // CDR (authoritative)
  // -------------------------------------------------------------------------

  async applyCdr(
    cdr: SignalwireParsedCdr,
    raw: Record<string, unknown>,
  ): Promise<{ duplicate: boolean; applied: boolean; reason?: string }> {
    const dedupeKey = `cdr:${cdr.leg}:${cdr.uuid}`;
    let call: SignalwireCall | null = null;
    if (cdr.leg === 'A') {
      call = await this.prisma.signalwireCall.findUnique({ where: { fsCallUuid: cdr.uuid } });
    } else if (cdr.callId) {
      call = await this.prisma.signalwireCall.findUnique({ where: { id: cdr.callId } });
    } else if (cdr.aLegUuid) {
      call = await this.prisma.signalwireCall.findUnique({ where: { fsCallUuid: cdr.aLegUuid } });
    }
    const event = await this.recordEvent({
      dedupeKey,
      source: 'CDR',
      eventType: `cdr.${cdr.leg.toLowerCase()}`,
      callId: call?.id ?? null,
      fsCallUuid: cdr.uuid,
      occurredAt: cdr.endedAt,
      payload: { summary: { ...cdr }, variables: pickCdrVariables(raw) },
    });
    await this.status.mark('cdr', 'pass', `Last CDR received (${cdr.leg} leg).`);
    if (!event) return { duplicate: true, applied: false };

    if (!call) {
      // A call the API never authorized (refused at the switch, or a probe). Kept in
      // the ledger for diagnostics; nothing to update.
      await this.finishEvent(event.id, dedupeKey, false, 'unknown_call');
      return { duplicate: false, applied: false, reason: 'unknown_call' };
    }

    if (cdr.leg === 'B') {
      const carrierCode = cdr.sipCode;
      await this.updateFacts(call.id, {
        fsBridgeUuid: cdr.uuid,
        codecCarrier: cdr.codec,
        gatewayName: cdr.gatewayName ?? call.gatewayName,
        // The carrier's own failure code is the most precise explanation of an
        // unanswered call; it never overrides the outcome of an answered one.
        ...(call.answeredAt == null && carrierCode
          ? { sipResponseCode: carrierCode, sipReason: cdr.sipReason }
          : {}),
        transcoded:
          call.codecBrowser && cdr.codec
            ? call.codecBrowser.toUpperCase() !== cdr.codec.toUpperCase()
            : undefined,
      });
      await this.finishEvent(event.id, dedupeKey, true);
      return { duplicate: false, applied: true };
    }

    const next = signalwireStatusFromCdr({
      billsec: cdr.billsec,
      hangupCause: cdr.hangupCause,
      sipCode: cdr.sipCode ?? call.sipResponseCode,
      answered: cdr.answered,
    });
    // Facts first: the CDR is authoritative for timing and cause whatever the status does.
    await this.updateFacts(call.id, {
      startedAt: cdr.startedAt ?? call.startedAt,
      ringingAt: call.ringingAt ?? cdr.progressAt,
      earlyMediaAt: call.earlyMediaAt ?? cdr.progressMediaAt,
      answeredAt: call.answeredAt ?? cdr.answeredAt,
      endedAt: cdr.endedAt ?? call.endedAt ?? new Date(),
      durationSeconds: cdr.durationSeconds,
      // SignalWire's billing increment is not documented; this is the switch's raw
      // answered time, reconciled later against SignalWire's own record.
      billableSeconds: cdr.billsec,
      hangupCause: cdr.hangupCause,
      sipResponseCode: call.sipResponseCode ?? cdr.sipCode,
      sipDisposition: cdr.disposition,
      codecBrowser: cdr.codec ?? call.codecBrowser,
      outcomeCategory: describeSignalwireOutcome({
        sipCode: call.sipResponseCode ?? cdr.sipCode,
        reasonPhrase: call.sipReason,
        hangupCause: cdr.hangupCause,
        answered: cdr.answered || call.answeredAt != null,
      }).category,
    });
    const result = await this.transition(call.id, next, 'CDR', {}, cdr.endedAt ?? new Date());
    // A terminal status that was already correct is still a successfully applied CDR,
    // and the CDR now owns it: a later lower-authority report can no longer revise it.
    const applied = result.applied || result.reason === 'duplicate_status';
    if (
      result.reason === 'duplicate_status' &&
      result.call &&
      isSignalwireTerminal(result.call.status as SignalwireCallStatus)
    ) {
      await this.prisma.signalwireCall.updateMany({
        where: { id: result.call.id, status: result.call.status },
        data: { statusSource: 'CDR' },
      });
    }
    await this.finishEvent(event.id, dedupeKey, applied, applied ? undefined : result.reason);
    if (!result.applied && result.call)
      this.emitCall(result.call, result.call.status as SignalwireCallStatus);
    return { duplicate: false, applied, reason: result.reason };
  }

  // -------------------------------------------------------------------------
  // Device reports (low authority)
  // -------------------------------------------------------------------------

  async deviceReport(
    user: SignalwirePrincipal,
    report: Omit<SignalwireDeviceCallReport, 'media'> & {
      media?: Partial<SignalwireMediaSummary>;
      seq?: number;
    },
  ): Promise<{ recorded: boolean; applied: boolean; callId: string | null }> {
    if (!UUID.test(report.intentId) || !UUID.test(report.deviceId))
      throw new BadRequestException('Invalid report.');
    const intent = await this.prisma.signalwireCallIntent.findUnique({
      where: { id: report.intentId },
    });
    if (!intent || intent.userId !== user.id || intent.deviceId !== report.deviceId) {
      throw new NotFoundException('Unknown call.');
    }
    const call = await this.prisma.signalwireCall.findUnique({ where: { intentId: intent.id } });
    const seq = Number.isInteger(report.seq) ? report.seq : 0;
    const dedupeKey = `device:${intent.id}:${report.event}:${report.sipCode ?? ''}:${seq}`;
    const event = await this.recordEvent({
      dedupeKey,
      source: 'DEVICE',
      eventType: `device.${report.event}`,
      callId: call?.id ?? null,
      fsCallUuid: call?.fsCallUuid ?? null,
      payload: {
        event: report.event,
        sipCode: report.sipCode ?? null,
        reason: report.reason?.slice(0, 120) ?? null,
        media: report.media ?? null,
      },
    });
    if (!event) return { recorded: false, applied: false, callId: call?.id ?? null };
    if (!call) {
      // The INVITE never reached the dialplan (e.g. registration lost, or refused by
      // policy before lookup). Nothing to transition; the event explains it.
      await this.finishEvent(event.id, dedupeKey, false, 'no_call_row');
      return { recorded: true, applied: false, callId: null };
    }

    if (report.media) {
      await this.updateFacts(call.id, { codecBrowser: report.media.codec ?? call.codecBrowser });
    }

    let next: SignalwireCallStatus | null = null;
    switch (report.event) {
      case 'invite_sent':
        next = 'INITIATED';
        break;
      case 'ringing':
        next = 'RINGING';
        break;
      case 'early_media':
        next = 'EARLY_MEDIA';
        break;
      case 'answered':
      case 'unhold':
        next = 'IN_PROGRESS';
        break;
      case 'hold':
        next = 'ON_HOLD';
        break;
      case 'ended':
        next = call.answeredAt ? 'COMPLETED' : 'CANCELED';
        break;
      case 'failed':
        next = signalwireStatusFromCdr({
          billsec: 0,
          hangupCause: null,
          sipCode: report.sipCode ?? null,
          answered: false,
        });
        if (report.sipCode && !call.sipResponseCode) {
          await this.updateFacts(call.id, {
            sipResponseCode: report.sipCode,
            sipReason: report.reason?.slice(0, 120) ?? null,
          });
        }
        break;
      default:
        next = null;
    }
    if (!next) {
      await this.finishEvent(event.id, dedupeKey, true);
      return { recorded: true, applied: true, callId: call.id };
    }
    const result = await this.transition(call.id, next, 'DEVICE');
    await this.finishEvent(
      event.id,
      dedupeKey,
      result.applied,
      result.applied ? undefined : result.reason,
    );
    return { recorded: true, applied: result.applied, callId: call.id };
  }

  // -------------------------------------------------------------------------
  // Reads and commands
  // -------------------------------------------------------------------------

  async list(
    userId: string,
    query: { cursor?: string; limit?: number; q?: string },
  ): Promise<SignalwireCallPageDto> {
    const limit = Math.min(100, Math.max(1, Math.trunc(query.limit ?? 25)));
    const digits = (query.q ?? '').replace(/\D/g, '').slice(0, 15);
    const where: Prisma.SignalwireCallWhereInput = { userId };
    if (digits) {
      where.OR = [
        { destinationE164: { contains: digits } },
        { fromE164: { contains: digits } },
        { toE164: { contains: digits } },
      ];
    }
    const rows = await this.prisma.signalwireCall.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(query.cursor && UUID.test(query.cursor) ? { cursor: { id: query.cursor }, skip: 1 } : {}),
    });
    const items = rows.slice(0, limit).map(toSignalwireCallDto);
    return { items, nextCursor: rows.length > limit ? rows[limit - 1].id : null };
  }

  async get(userId: string, callId: string): Promise<SignalwireCallDto> {
    if (!UUID.test(callId)) throw new NotFoundException('Unknown call.');
    const call = await this.prisma.signalwireCall.findUnique({ where: { id: callId } });
    if (!call || call.userId !== userId) throw new NotFoundException('Unknown call.');
    return toSignalwireCallDto(call);
  }

  async callForIntent(userId: string, intentId: string): Promise<SignalwireCallDto | null> {
    if (!UUID.test(intentId)) return null;
    const call = await this.prisma.signalwireCall.findUnique({ where: { intentId } });
    return call && call.userId === userId ? toSignalwireCallDto(call) : null;
  }

  /**
   * Server-side hangup. The browser ends its own call with a SIP BYE; this is the second,
   * independent path (a frozen tab, a lost socket). It is a durable command the host
   * agent executes on the loopback event socket.
   */
  async requestHangup(user: SignalwirePrincipal, callId: string): Promise<{ queued: true }> {
    if (!UUID.test(callId)) throw new NotFoundException('Unknown call.');
    const call = await this.prisma.signalwireCall.findUnique({ where: { id: callId } });
    if (!call || call.userId !== user.id) throw new NotFoundException('Unknown call.');
    if (isSignalwireTerminal(call.status as SignalwireCallStatus))
      throw new ConflictException('This call has already ended.');
    await this.enqueueHangup(call.fsCallUuid, 'user_request');
    await this.audit.log({
      userId: user.id,
      action: 'signalwire.hangup_requested',
      entityType: 'SignalwireCall',
      entityId: call.id,
    });
    return { queued: true };
  }

  async enqueueHangup(fsCallUuid: string, reason: string): Promise<void> {
    const pending = await this.prisma.signalwireFsCommand.findFirst({
      where: { kind: 'hangup', fsCallUuid, status: { in: ['PENDING', 'CLAIMED'] } },
      select: { id: true },
    });
    if (pending) return;
    await this.prisma.signalwireFsCommand.create({
      data: {
        kind: 'hangup',
        fsCallUuid,
        payload: { uuid: fsCallUuid, cause: 'NORMAL_CLEARING', reason },
        expiresAt: new Date(Date.now() + 2 * 60_000),
      },
    });
  }
}

/** The CDR variables worth keeping. Never the whole record: it carries SIP headers. */
function pickCdrVariables(raw: Record<string, unknown>): Record<string, unknown> {
  const v = (raw?.['variables'] ?? {}) as Record<string, unknown>;
  const keep = [
    'uuid',
    'direction',
    'hangup_cause',
    'sip_hangup_disposition',
    'sip_term_status',
    'last_bridge_proto_specific_hangup_cause',
    'sip_invite_failure_status',
    'sip_invite_failure_phrase',
    'duration',
    'billsec',
    'progresssec',
    'answersec',
    'read_codec',
    'write_codec',
    'sip_gateway_name',
    'signalwire_call_id',
    'signalwire_intent_id',
  ];
  const out: Record<string, unknown> = {};
  for (const key of keep) if (v[key] !== undefined) out[key] = v[key];
  return out;
}
