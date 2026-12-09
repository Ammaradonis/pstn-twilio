import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { SoftphoneCall, TelephonyProvider } from '@prisma/client';
import {
  normalizePstnDestination,
  type PstnCallDto,
  type PstnCallDirection,
  type PstnCallPageDto,
  type PstnCallStatus,
  type PstnPrepareCallDto,
  type PstnPrepareCallInput,
  type PstnProvider,
} from '@pstn-twilio/shared';

import { PrismaService } from '../prisma/prisma.service';
import { SoftphoneCallsService } from '../softphone/softphone-calls.service';
import { SoftphoneIntentsService } from '../softphone/softphone-intents.service';

import { PstnNumbersService } from './pstn-numbers.service';
import { PstnConfig } from './pstn.config';

/**
 * The provider-scoped view of the shared call ledger.
 *
 * Isolation is the entire point of this class: every method takes a `provider` and
 * proves the row belongs to it before doing anything, so `/api/voipms/calls/:id`
 * cannot read, hang up, hold or answer a Telnyx (or BulkVS) call even if the caller
 * guesses the id. The actual work is delegated to the existing softphone services,
 * which already own the intent, state-machine, bridge-queue and claim logic. That
 * is deliberate: a second hang-up implementation would be a second place for a
 * ghost call to survive.
 */

const TERMINAL: readonly PstnCallStatus[] = [
  'COMPLETED',
  'BUSY',
  'FAILED',
  'NO_ANSWER',
  'CANCELED',
];

/** The header the browser must put the intent id in. FreeSWITCH forwards it as a variable. */
export const PSTN_INTENT_HEADER = 'X-Pstn-Intent';

@Injectable()
export class PstnCallsService {
  private readonly logger = new Logger(PstnCallsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly intents: SoftphoneIntentsService,
    private readonly calls: SoftphoneCallsService,
    private readonly numbers: PstnNumbersService,
    private readonly config: PstnConfig,
  ) {}

  // ------------------------------------------------------------------ reading

  async list(
    userId: string,
    provider: PstnProvider,
    options: { cursor?: string; limit?: number; direction?: PstnCallDirection } = {},
  ): Promise<PstnCallPageDto> {
    const limit = Math.min(Math.max(options.limit ?? 25, 1), 100);
    const rows = await this.prisma.softphoneCall.findMany({
      where: {
        userId,
        provider: provider as TelephonyProvider,
        ...(options.direction ? { direction: options.direction } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: limit + 1,
      ...(options.cursor ? { cursor: { id: options.cursor }, skip: 1 } : {}),
      include: { recordings: { select: { status: true, storedAt: true }, take: 1 } },
    });
    const hasMore = rows.length > limit;
    const items = rows.slice(0, limit).map((row) => toPstnCallDto(row, row.recordings));
    return { items, nextCursor: hasMore ? (items[items.length - 1]?.id ?? null) : null };
  }

  async get(userId: string, provider: PstnProvider, callId: string): Promise<PstnCallDto> {
    const row = await this.prisma.softphoneCall.findFirst({
      where: { id: callId, userId, provider: provider as TelephonyProvider },
      include: { recordings: { select: { status: true, storedAt: true }, take: 1 } },
    });
    if (!row) throw new NotFoundException('Call not found.');
    return toPstnCallDto(row, row.recordings);
  }

  /**
   * The isolation gate. Every mutation goes through it, and it answers NotFound —
   * not Forbidden — for a call owned by another provider or user, so a wrong id
   * reveals nothing.
   */
  private async requireCall(
    userId: string,
    provider: PstnProvider,
    callId: string,
  ): Promise<SoftphoneCall> {
    const call = await this.prisma.softphoneCall.findFirst({
      where: { id: callId, userId, provider: provider as TelephonyProvider },
    });
    if (!call) throw new NotFoundException('Call not found.');
    return call;
  }

  // ----------------------------------------------------------------- outbound

  /**
   * Mints a single-use outbound authorization.
   *
   * The browser does not place a call here; it receives an intent id and then sends
   * an ordinary SIP INVITE. FreeSWITCH asks the API whether that INVITE may reach
   * the carrier, and the API answers with an extension that bridges through *this
   * provider's* gateway with *this number's* caller ID. There is deliberately no
   * server-side originate endpoint: one would be an unrestricted call-control
   * surface reachable with a stolen JWT.
   */
  async prepare(
    userId: string,
    provider: PstnProvider,
    deviceId: string,
    input: PstnPrepareCallInput,
  ): Promise<PstnPrepareCallDto> {
    if (!this.config.enabled(provider)) {
      throw new BadRequestException({
        message: `${provider === 'VOIPMS' ? 'VoIP.ms' : 'Telnyx'} calling is switched off on this server.`,
        reason: 'provider_disabled',
      });
    }

    const number = await this.numbers.requireDialable(userId, provider, input.phoneNumberId);

    const prepared = await this.intents.prepare(
      userId,
      deviceId,
      {
        phoneNumberId: input.phoneNumberId,
        destinationNumber: input.destinationNumber,
        recordCall: input.recordCall,
      },
      {
        provider: provider as TelephonyProvider,
        checkDestination: (raw: string) =>
          normalizePstnDestination(raw, {
            allowInternational: this.config.allowInternational(provider),
            allowedCountryCodes: this.config.permittedCountryCodes,
          }),
      },
    );

    this.logger.log(
      `Prepared ${provider} outbound intent ${prepared.intentId} for number ${number.id}`,
    );

    return {
      provider,
      intentId: prepared.intentId,
      numberId: prepared.phoneNumberId,
      callerIdE164: prepared.callerIdE164,
      destinationE164: prepared.destinationE164,
      requestUri: prepared.requestUri,
      intentHeader: PSTN_INTENT_HEADER,
      expiresAt: prepared.expiresAt,
      recordCall: prepared.recordCall,
    };
  }

  // ------------------------------------------------------------------ control

  async hangup(userId: string, provider: PstnProvider, callId: string): Promise<{ queued: true }> {
    const call = await this.requireCall(userId, provider, callId);
    if (TERMINAL.includes(call.status as PstnCallStatus)) return { queued: true };
    return this.calls.hangup(userId, callId);
  }

  async hold(
    userId: string,
    provider: PstnProvider,
    callId: string,
    onHold: boolean,
  ): Promise<{ queued: true }> {
    await this.requireCall(userId, provider, callId);
    return this.calls.hold(userId, callId, onHold);
  }

  async sendDtmf(
    userId: string,
    provider: PstnProvider,
    callId: string,
    digits: string,
  ): Promise<{ queued: true }> {
    await this.requireCall(userId, provider, callId);
    return this.calls.sendDtmf(userId, callId, digits);
  }

  async claim(
    userId: string,
    provider: PstnProvider,
    callId: string,
    deviceId: string,
  ): Promise<{ claimed: boolean; answeringDeviceId: string | null }> {
    await this.requireCall(userId, provider, callId);
    return this.calls.claimInbound(userId, callId, deviceId);
  }

  async decline(
    userId: string,
    provider: PstnProvider,
    callId: string,
    deviceId: string,
  ): Promise<{ declined: true }> {
    await this.requireCall(userId, provider, callId);
    return this.calls.declineInbound(userId, callId, deviceId);
  }
}

// ---------------------------------------------------------------------------

export function toPstnCallDto(
  row: SoftphoneCall,
  recordings: Array<{ status: string; storedAt: Date | null }> = [],
): PstnCallDto {
  const duration =
    row.durationSeconds ??
    (row.answeredAt && row.endedAt
      ? Math.max(0, Math.round((row.endedAt.getTime() - row.answeredAt.getTime()) / 1000))
      : null);
  const recording = recordings[0];

  return {
    id: row.id,
    provider: row.provider as PstnProvider,
    direction: row.direction as PstnCallDirection,
    status: row.status as PstnCallStatus,
    fromE164: row.fromE164,
    toE164: row.toE164,
    selectedCallerId: row.selectedCallerId,
    numberId: row.phoneNumberId,
    deviceId: row.deviceId,
    answeringDeviceId: row.answeringDeviceId,
    durationSeconds: duration,
    billableSeconds: row.billableSeconds,
    hangupCause: row.hangupCause,
    sipResponseCode: row.sipResponseCode,
    errorDetail: row.errorDetail,
    startedAt: row.startedAt?.toISOString() ?? null,
    answeredAt: row.answeredAt?.toISOString() ?? null,
    endedAt: row.endedAt?.toISOString() ?? null,
    hasRecording: Boolean(recording),
    recordingReady: recording?.status === 'COMPLETED' && recording.storedAt !== null,
  };
}
