import { Injectable, Logger, Optional } from '@nestjs/common';
import {
  CallDirection,
  Call,
  CallRecording,
  CallStatus,
  OutboundCallIntent,
  PhoneNumber,
  RecordingStatus,
  WebhookProvider,
} from '@prisma/client';
import { normalizeDialablePhoneNumber } from '@pstn-twilio/shared';
import twilio from 'twilio';

import { AGENT_FALLBACK_QUERY, VAPI_TWILIO_INBOUND_URL } from '../ai-calls/inbound-calls.service';
import { callOutcomeCodes } from '../calls/calls.mapper';
import { PrismaService } from '../prisma/prisma.service';
import { RealtimeService } from '../realtime/realtime.service';
import { recordsInboundCalls } from '../recordings/inbound-recording';
import { RedisService } from '../redis/redis.service';
import { TwilioService } from '../twilio/twilio.service';
import { VoiceAppCallsService } from '../voice-app/voice-app-calls.service';

import { mapTwilioCallStatus } from './voice-status.mapper';

// Deduplication TTL in Redis: 24 hours covers Twilio's longest possible retry
// window and lets us safely expire entries without keeping them forever.
const DEDUPE_TTL_SECONDS = 24 * 60 * 60;

export interface InboundVoiceParams {
  CallSid?: string;
  From?: string;
  To?: string;
  CallStatus?: string;
  Direction?: string;
  [key: string]: string | undefined;
}

export interface OutboundVoiceParams {
  CallSid?: string;
  From?: string;
  To?: string;
  selectedNumberId?: string;
  destinationNumber?: string;
  outboundIntentId?: string;
  [key: string]: string | undefined;
}

export interface CallStatusParams {
  CallSid?: string;
  ParentCallSid?: string;
  CallStatus?: string;
  CallDuration?: string;
  Duration?: string;
  Direction?: string;
  From?: string;
  To?: string;
  Price?: string;
  PriceUnit?: string;
  Timestamp?: string;
  ErrorCode?: string;
  ErrorMessage?: string;
  SipResponseCode?: string;
  [key: string]: string | undefined;
}

export interface RecordingStatusParams {
  AccountSid?: string;
  CallSid?: string;
  ParentCallSid?: string;
  RecordingSid?: string;
  RecordingUrl?: string;
  RecordingStatus?: string;
  RecordingDuration?: string;
  RecordingChannels?: string;
  RecordingSource?: string;
  RecordingTrack?: string;
  Timestamp?: string;
  ErrorCode?: string;
  ErrorMessage?: string;
  [key: string]: string | undefined;
}

export interface VoicemailParams {
  CallSid?: string;
  From?: string;
  To?: string;
  DialCallStatus?: string;
  CallStatus?: string;
  [key: string]: string | undefined;
}

type CallWithRecordings = Call & { recordings?: CallRecording[] };
type OutboundCallIntentWithNumber = OutboundCallIntent & { phoneNumber: PhoneNumber };

const RECORDING_CALLBACK_EVENTS = ['in-progress', 'completed', 'absent'] as const;
// Dial outcomes that leave the caller unanswered: the browser timed out, the
// call was declined, or no device was online to ring.
const AGENT_HANDOFF_DIAL_STATUSES = new Set(['no-answer', 'busy', 'failed']);

export interface InboundRouting {
  // Hand calls the browser doesn't answer to the Vapi agent.
  agentFallback?: boolean;
}
const CALL_WITH_RECORDINGS_INCLUDE = {
  recordings: { orderBy: { createdAt: 'desc' as const } },
};
const CALL_STATUS_RANK: Record<CallStatus, number> = {
  [CallStatus.INITIATED]: 1,
  [CallStatus.RINGING]: 2,
  [CallStatus.IN_PROGRESS]: 3,
  [CallStatus.COMPLETED]: 4,
  [CallStatus.BUSY]: 4,
  [CallStatus.FAILED]: 4,
  [CallStatus.NO_ANSWER]: 4,
  [CallStatus.CANCELED]: 4,
};
type DialRecordingAttributes = {
  record: 'record-from-answer-dual';
  recordingStatusCallback: string;
  recordingStatusCallbackMethod: 'POST';
  recordingStatusCallbackEvent: Array<(typeof RECORDING_CALLBACK_EVENTS)[number]>;
  recordingTrack: 'both';
  trim: 'do-not-trim';
};

@Injectable()
export class VoiceWebhookService {
  private readonly logger = new Logger(VoiceWebhookService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly twilio: TwilioService,
    private readonly realtime: RealtimeService,
    private readonly redis: RedisService,
    @Optional() private readonly voiceApp?: VoiceAppCallsService,
  ) {}

  async handleInbound(params: InboundVoiceParams, routing: InboundRouting = {}): Promise<string> {
    const callSid = params.CallSid ?? '';
    const to = params.To ?? '';
    const from = params.From ?? '';
    if (!callSid || !to) {
      this.logger.warn('Inbound voice webhook missing CallSid or To');
      return rejectTwiml();
    }

    const phoneNumber = await this.prisma.phoneNumber.findUnique({
      where: { phoneNumberE164: to },
    });

    // Incoming calls are a per-number setting. Switched off, the caller gets a
    // busy signal before anything is logged and before a device rings; the
    // number still places outbound calls and texts.
    if (phoneNumber && !phoneNumber.inboundCallsEnabled) {
      this.logger.log(`Incoming calls are off for ${to}: rejected call ${callSid}`);
      return rejectTwiml();
    }

    await this.recordWebhookEvent(`voice:inbound:${callSid}`, 'voice.inbound', callSid, params);

    if (!phoneNumber) {
      this.logger.warn(`Inbound call to unknown number ${to} (sid ${callSid})`);
      return rejectTwiml();
    }
    if (!phoneNumber.active || !phoneNumber.userId) {
      return rejectTwiml();
    }

    const call = await this.upsertCall({
      twilioCallSid: callSid,
      phoneNumberId: phoneNumber.id,
      direction: CallDirection.INBOUND,
      fromE164: from,
      toE164: to,
      statusRaw: params.CallStatus ?? 'ringing',
      rawPayload: params,
    });

    this.realtime.callInboundRinging({
      numberId: phoneNumber.id,
      call: toCallDto(call),
    });

    // Numbers of voice app users ring their devices and linked phones, with
    // blocking and voicemail. Everyone else keeps the browser-only routing.
    if (this.voiceApp && (await this.voiceApp.isVoiceUser(phoneNumber.userId))) {
      try {
        return await this.voiceApp.inboundTwiml(params, phoneNumber, call.id);
      } catch (err) {
        this.logger.error(
          `Voice app routing failed for ${callSid}: ${err instanceof Error ? err.message : 'unknown'}`,
        );
        return this.voiceApp.voicemailTwiml(null, null);
      }
    }

    const identity = this.twilio.voiceIdentity(phoneNumber.userId);
    const response = new twilio.twiml.VoiceResponse();
    const dial = response.dial({
      answerOnBridge: true,
      timeout: 30,
      action: `${this.twilio.webhookBaseUrl}/webhooks/twilio/voice/dial-complete${
        routing.agentFallback ? `?${AGENT_FALLBACK_QUERY}` : ''
      }`,
      method: 'POST',
      timeLimit: 3600,
      // The browser that answers records the call (see recordCall below).
      record: 'do-not-record',
    });
    const client = dial.client({
      statusCallback: `${this.twilio.webhookBaseUrl}/webhooks/twilio/voice/status`,
      statusCallbackMethod: 'POST',
      statusCallbackEvent: ['initiated', 'ringing', 'answered', 'completed'],
    });
    client.identity(identity);
    // All of the user's numbers ring the same browser identity; tell the
    // incoming-call popup which of them was dialed.
    client.parameter({ name: 'calledNumber', value: phoneNumber.phoneNumberE164 });
    // The browser files its recording under this call, not its own leg.
    client.parameter({ name: 'parentCallSid', value: callSid });
    client.parameter({ name: 'recordCall', value: String(recordsInboundCalls(phoneNumber.tags)) });
    return response.toString();
  }

  async handleVoicemail(params: VoicemailParams, routing: InboundRouting = {}): Promise<string> {
    // Keep the legacy voicemail URL safe for calls already ringing at deploy.
    // Never play a greeting or execute Record on an unanswered call.
    if (params.DialCallStatus === 'completed' || params.DialBridged === 'true') {
      const response = new twilio.twiml.VoiceResponse();
      response.hangup();
      return response.toString();
    }
    if (routing.agentFallback && AGENT_HANDOFF_DIAL_STATUSES.has(params.DialCallStatus ?? '')) {
      return agentHandoffTwiml();
    }
    return rejectTwiml();
  }

  handleVoicemailComplete(): string {
    return rejectTwiml();
  }

  async handleOutbound(params: OutboundVoiceParams, identity: string | undefined): Promise<string> {
    const callSid = params.CallSid ?? '';
    const selectedNumberId = params.selectedNumberId;
    const rawDestinationNumber = params.destinationNumber;
    const outboundIntentId = params.outboundIntentId;
    if (!callSid) {
      this.logger.warn('Outbound voice webhook missing CallSid');
      return hangupTwiml('Missing call context.');
    }
    if (!identity) {
      this.logger.warn(`Outbound voice webhook missing client identity for ${callSid}`);
      await this.recordOutboundRejection(callSid, 'missing_identity', params);
      return hangupTwiml('Missing browser identity.');
    }
    if (!selectedNumberId || !rawDestinationNumber || !outboundIntentId) {
      this.logger.warn(
        'Outbound voice webhook missing selectedNumberId/destinationNumber/outboundIntentId',
      );
      await this.recordOutboundRejection(callSid, 'missing_parameters', params);
      return hangupTwiml('Missing call parameters.');
    }
    const destinationNumber = normalizeDialablePhoneNumber(rawDestinationNumber);
    if (!destinationNumber) {
      await this.recordOutboundRejection(callSid, 'invalid_destination', params);
      return hangupTwiml('Destination must be a valid phone number.');
    }

    const intent = await this.consumeOutboundIntent({
      outboundIntentId,
      callSid,
      identity,
      selectedNumberId,
      destinationNumber,
    });
    if (!intent) {
      await this.recordOutboundRejection(callSid, 'invalid_or_expired_intent', params);
      return hangupTwiml('Call authorization expired. Please prepare the call again.');
    }
    const phoneNumber = intent.phoneNumber;

    void this.persistOutboundStart({
      twilioCallSid: callSid,
      phoneNumberId: phoneNumber.id,
      direction: CallDirection.OUTBOUND,
      // Store the PSTN caller ID in the E.164 field; keep the SDK identity in
      // browserIdentity so call history and downstream integrations receive a
      // valid phone number for `from`.
      fromE164: phoneNumber.phoneNumberE164,
      toE164: destinationNumber,
      selectedCallerId: phoneNumber.phoneNumberE164,
      destinationE164: destinationNumber,
      browserIdentity: identity ?? null,
      statusRaw: params.CallStatus ?? 'initiated',
      rawPayload: params,
    });

    const response = new twilio.twiml.VoiceResponse();
    const dial = response.dial({
      callerId: phoneNumber.phoneNumberE164,
      answerOnBridge: true,
      // Hard cap of 1 hour prevents runaway charges and unexpectedly large
      // dual-channel recordings from accumulating on long-lived calls.
      timeLimit: 3600,
      ...(intent.recordCall ? this.recordingDialAttributes() : {}),
    });
    dial.number(
      {
        statusCallback: `${this.twilio.webhookBaseUrl}/webhooks/twilio/voice/status`,
        statusCallbackMethod: 'POST',
        statusCallbackEvent: ['initiated', 'ringing', 'answered', 'completed'],
      },
      destinationNumber,
    );
    return response.toString();
  }

  async handleStatus(params: CallStatusParams): Promise<void> {
    const callSid = params.CallSid;
    const statusRaw = params.CallStatus;
    if (!callSid || !statusRaw) return;

    const dedupeKey = `voice:status:${callSid}:${statusRaw}`;
    if (await this.alreadyProcessed(dedupeKey)) return;

    const ownLeg = await this.prisma.call.findUnique({ where: { twilioCallSid: callSid } });
    const parentRow =
      !ownLeg && params.ParentCallSid
        ? await this.prisma.call.findUnique({ where: { twilioCallSid: params.ParentCallSid } })
        : null;
    const existing = ownLeg ?? parentRow;
    // An incoming call to a number with calls switched off was never logged;
    // keep its status callbacks out of the call history too.
    if (!existing && params.Direction === 'inbound' && (await this.inboundCallsOff(params.To))) {
      return;
    }
    const newStatus = mapTwilioCallStatus(statusRaw);
    const newRank = CALL_STATUS_RANK[newStatus];
    const duration = parseDuration(params.CallDuration ?? params.Duration);
    // Twilio reports the destination's leg (the <Dial><Number> side) as a
    // separate CallSid whose outcome also describes this call: its "answered"
    // is the moment the two legs were bridged, and its SIP status is why a call
    // that never connected failed. Its duration and its end are the *other*
    // half of the call, so they must never be written onto this row.
    const describingDestinationLeg = Boolean(parentRow && !ownLeg);
    // A row that already has an answer time describes a call someone picked up.
    // No late "busy"/"no-answer" callback may turn that into a missed call.
    const alreadyAnswered =
      Boolean(existing?.answeredAt) ||
      existing?.status === CallStatus.IN_PROGRESS ||
      existing?.status === CallStatus.COMPLETED;
    // The destination's SIP status (603 declined, 486 busy, 404 no such number)
    // arrives on its own leg and explains why the call never connected. Keep it
    // when a later callback for the other leg replaces the stored payload.
    const previous = (existing?.rawPayload ?? {}) as Record<string, unknown>;
    const rawPayload: Record<string, unknown> = {
      ...(params as Record<string, unknown>),
      SipResponseCode: params.SipResponseCode || previous.SipResponseCode,
      ErrorCode: params.ErrorCode || previous.ErrorCode,
    };

    if (describingDestinationLeg && existing) {
      const updateData: Record<string, unknown> = { rawPayload };
      if (newStatus === CallStatus.IN_PROGRESS && !existing.answeredAt) {
        updateData.answeredAt = new Date();
      }
      if (!alreadyAnswered && newRank > CALL_STATUS_RANK[existing.status]) {
        // Nobody picked up, so the destination's own outcome is the call's.
        updateData.status = newStatus;
        if (newRank >= CALL_STATUS_RANK[CallStatus.BUSY]) updateData.endedAt = new Date();
      }
      if (alreadyAnswered && newStatus === CallStatus.COMPLETED && !existing.endedAt) {
        updateData.status = CallStatus.COMPLETED;
        updateData.endedAt = new Date();
      }
      const call = await this.prisma.call.update({
        where: { twilioCallSid: existing.twilioCallSid ?? callSid },
        data: updateData,
      });
      this.realtime.callStatusUpdated({ numberId: call.phoneNumberId, call: toCallDto(call) });
      await this.completeWebhookEvent(dedupeKey, 'voice.status', callSid, params);
      return;
    }

    const updateData: Record<string, unknown> = {
      status: existing?.status ?? newStatus,
      rawPayload,
    };
    if (!existing || (!alreadyAnswered && newRank > CALL_STATUS_RANK[existing.status])) {
      updateData.status = newStatus;
    }
    // An answered call can still only finish; a terminal callback that is not
    // "completed" for a call that was answered is a protocol anomaly, not news.
    if (alreadyAnswered && newStatus === CallStatus.COMPLETED) {
      updateData.status = CallStatus.COMPLETED;
    }
    if (duration !== null) updateData.durationSeconds = duration;
    if (params.Price) updateData.price = params.Price;
    if (params.PriceUnit) updateData.priceUnit = params.PriceUnit;
    if (params.ParentCallSid && ownLeg) {
      updateData.parentCallSid = params.ParentCallSid;
    }
    if (newStatus === CallStatus.IN_PROGRESS && !existing?.answeredAt) {
      updateData.answeredAt = new Date();
    }
    if (
      newStatus === CallStatus.COMPLETED ||
      newStatus === CallStatus.FAILED ||
      newStatus === CallStatus.BUSY ||
      newStatus === CallStatus.NO_ANSWER ||
      newStatus === CallStatus.CANCELED
    ) {
      if (!existing?.endedAt) updateData.endedAt = new Date();
    }

    const call = existing
      ? await this.prisma.call.update({
          where: { twilioCallSid: existing.twilioCallSid ?? callSid },
          data: updateData,
        })
      : await this.prisma.call.create({
          data: {
            twilioCallSid: callSid,
            parentCallSid: params.ParentCallSid ?? null,
            direction:
              params.Direction?.includes('outbound') === true
                ? CallDirection.OUTBOUND
                : CallDirection.INBOUND,
            fromE164: params.From ?? '',
            toE164: params.To ?? '',
            status: newStatus,
            rawPayload: params as never,
            startedAt: new Date(),
          },
        });

    this.realtime.callStatusUpdated({
      numberId: call.phoneNumberId,
      call: toCallDto(call),
    });
    await this.completeWebhookEvent(dedupeKey, 'voice.status', callSid, params);
  }

  async handleRecording(
    params: RecordingStatusParams,
    options: { kind?: string } = {},
  ): Promise<void> {
    const callSid = params.CallSid;
    const recordingSid = params.RecordingSid;
    const statusRaw = params.RecordingStatus;
    if (!callSid || !recordingSid || !statusRaw) return;

    const isVoicemail = options.kind === 'voicemail';
    const dedupeKey = `voice:recording:${recordingSid}:${statusRaw}`;
    if (await this.alreadyProcessed(dedupeKey)) return;

    const call = await this.findCallForRecording(params);
    const existingRecording = await this.prisma.callRecording.findUnique({
      where: { twilioRecordingSid: recordingSid },
    });
    const status = mapRecordingStatus(statusRaw);
    const duration = parseDuration(params.RecordingDuration);
    const channels = parseDuration(params.RecordingChannels);
    const startedAt =
      existingRecording?.startedAt ??
      (status === RecordingStatus.IN_PROGRESS ? new Date() : undefined);

    await this.prisma.callRecording.upsert({
      where: { twilioRecordingSid: recordingSid },
      update: {
        callId: call?.id ?? existingRecording?.callId ?? null,
        twilioCallSid: callSid,
        recordingUrl: params.RecordingUrl ?? existingRecording?.recordingUrl ?? null,
        status,
        durationSeconds: duration ?? existingRecording?.durationSeconds ?? null,
        channels: channels ?? existingRecording?.channels ?? null,
        source: isVoicemail
          ? 'voicemail'
          : (params.RecordingSource ?? existingRecording?.source ?? null),
        track: params.RecordingTrack ?? existingRecording?.track ?? null,
        rawPayload: params as never,
        startedAt,
      },
      create: {
        callId: call?.id ?? null,
        twilioCallSid: callSid,
        twilioRecordingSid: recordingSid,
        recordingUrl: params.RecordingUrl ?? null,
        status,
        durationSeconds: duration,
        channels,
        source: isVoicemail ? 'voicemail' : (params.RecordingSource ?? null),
        track: params.RecordingTrack ?? null,
        rawPayload: params as never,
        startedAt,
      },
    });

    if (call) {
      const updatedCall = await this.prisma.call.findUnique({
        where: { id: call.id },
        include: CALL_WITH_RECORDINGS_INCLUDE,
      });
      if (updatedCall) {
        this.realtime.callStatusUpdated({
          numberId: updatedCall.phoneNumberId,
          call: toCallDto(updatedCall),
        });
      }
    }

    await this.completeWebhookEvent(
      dedupeKey,
      isVoicemail ? 'voice.voicemail' : 'voice.recording',
      recordingSid,
      params,
    );
  }

  handleFallback(): string {
    return rejectTwiml();
  }

  private async consumeOutboundIntent(input: {
    outboundIntentId: string;
    callSid: string;
    identity: string;
    selectedNumberId: string;
    destinationNumber: string;
  }): Promise<OutboundCallIntentWithNumber | null> {
    const intent = (await this.prisma.outboundCallIntent.findUnique({
      where: { id: input.outboundIntentId },
      include: { phoneNumber: true },
    })) as OutboundCallIntentWithNumber | null;
    if (!intent) {
      this.logger.warn(
        `Outbound call ${input.callSid} used unknown intent ${input.outboundIntentId}`,
      );
      return null;
    }

    const sameCallRetry = intent.consumedByCallSid === input.callSid;
    if (intent.consumedAt && !sameCallRetry) {
      this.logger.warn(
        `Outbound call ${input.callSid} attempted to reuse consumed intent ${intent.id}`,
      );
      return null;
    }

    const now = new Date();
    if (!sameCallRetry && intent.expiresAt <= now) {
      this.logger.warn(`Outbound call ${input.callSid} used expired intent ${intent.id}`);
      return null;
    }

    const phoneNumber = intent.phoneNumber;
    const expectedIdentity = phoneNumber.userId
      ? this.twilio.voiceIdentity(phoneNumber.userId)
      : null;
    if (
      !phoneNumber.active ||
      !phoneNumber.capabilitiesVoice ||
      !phoneNumber.userId ||
      intent.identity !== input.identity ||
      expectedIdentity !== input.identity ||
      intent.phoneNumberId !== input.selectedNumberId ||
      intent.destinationE164 !== input.destinationNumber ||
      intent.selectedCallerId !== phoneNumber.phoneNumberE164
    ) {
      this.logger.warn(
        `Outbound call ${input.callSid} failed intent validation for intent ${intent.id}`,
      );
      return null;
    }

    if (sameCallRetry) return intent;

    const consumed = await this.prisma.outboundCallIntent.updateMany({
      where: {
        id: intent.id,
        consumedAt: null,
        expiresAt: { gt: now },
      },
      data: {
        consumedAt: now,
        consumedByCallSid: input.callSid,
      },
    });
    if (consumed.count !== 1) {
      this.logger.warn(`Outbound call ${input.callSid} lost intent consumption race ${intent.id}`);
      return null;
    }

    return { ...intent, consumedAt: now, consumedByCallSid: input.callSid };
  }

  private async recordOutboundRejection(
    callSid: string,
    reason: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    await this.recordWebhookEvent(
      `voice:outbound-rejected:${callSid}:${reason}`,
      'voice.outbound.rejected',
      callSid,
      { ...payload, rejectionReason: reason },
    );
  }

  private async persistOutboundStart(input: {
    twilioCallSid: string;
    phoneNumberId: string;
    direction: CallDirection;
    fromE164: string;
    toE164: string;
    statusRaw: string;
    rawPayload: Record<string, unknown>;
    selectedCallerId?: string;
    destinationE164?: string;
    browserIdentity?: string | null;
  }): Promise<void> {
    try {
      await this.recordWebhookEvent(
        `voice:outbound:${input.twilioCallSid}`,
        'voice.outbound',
        input.twilioCallSid,
        input.rawPayload,
      );
      const call = await this.upsertCall(input);
      this.realtime.callStatusUpdated({
        numberId: input.phoneNumberId,
        call: toCallDto(call),
      });
    } catch (err) {
      this.logger.warn(
        `Outbound call persistence failed for ${input.twilioCallSid}: ${
          err instanceof Error ? err.message : 'unknown'
        }`,
      );
    }
  }

  private recordingDialAttributes(): DialRecordingAttributes {
    return {
      record: 'record-from-answer-dual',
      recordingStatusCallback: `${this.twilio.webhookBaseUrl}/webhooks/twilio/voice/recording`,
      recordingStatusCallbackMethod: 'POST',
      recordingStatusCallbackEvent: [...RECORDING_CALLBACK_EVENTS],
      recordingTrack: 'both',
      trim: 'do-not-trim',
    };
  }

  /**
   * Whether the dialled number has incoming calls switched off. Only used by the
   * status callback, which has no call row to read the number from: an unknown
   * number answers false, so its callbacks keep the behaviour they always had.
   */
  private async inboundCallsOff(to: string | undefined): Promise<boolean> {
    if (!to) return false;
    const number = await this.prisma.phoneNumber.findUnique({
      where: { phoneNumberE164: to },
      select: { inboundCallsEnabled: true },
    });
    return number !== null && !number.inboundCallsEnabled;
  }

  private async findCallForRecording(params: RecordingStatusParams): Promise<Call | null> {
    const callSid = params.CallSid;
    if (callSid) {
      const call = await this.prisma.call.findUnique({ where: { twilioCallSid: callSid } });
      if (call) return call;
    }
    if (params.ParentCallSid) {
      return this.prisma.call.findUnique({ where: { twilioCallSid: params.ParentCallSid } });
    }
    return null;
  }

  private async upsertCall(input: {
    twilioCallSid: string;
    phoneNumberId: string;
    direction: CallDirection;
    fromE164: string;
    toE164: string;
    statusRaw: string;
    rawPayload: Record<string, unknown>;
    selectedCallerId?: string;
    destinationE164?: string;
    browserIdentity?: string | null;
  }): Promise<Call> {
    const status = mapTwilioCallStatus(input.statusRaw);
    const existing = await this.prisma.call.findUnique({
      where: { twilioCallSid: input.twilioCallSid },
    });
    if (existing) {
      const updateData: Record<string, unknown> = {
        phoneNumberId: input.phoneNumberId,
        direction: input.direction,
        fromE164: input.fromE164,
        toE164: input.toE164,
        selectedCallerId: input.selectedCallerId ?? existing.selectedCallerId,
        destinationE164: input.destinationE164 ?? existing.destinationE164,
        browserIdentity: input.browserIdentity ?? existing.browserIdentity,
        rawPayload: input.rawPayload as never,
        startedAt: existing.startedAt ?? new Date(),
      };
      if (CALL_STATUS_RANK[status] >= CALL_STATUS_RANK[existing.status]) {
        updateData.status = status;
      }
      return this.prisma.call.update({
        where: { twilioCallSid: input.twilioCallSid },
        data: updateData,
      });
    }
    return this.prisma.call.create({
      data: {
        twilioCallSid: input.twilioCallSid,
        phoneNumberId: input.phoneNumberId,
        direction: input.direction,
        fromE164: input.fromE164,
        toE164: input.toE164,
        selectedCallerId: input.selectedCallerId ?? null,
        destinationE164: input.destinationE164 ?? null,
        browserIdentity: input.browserIdentity ?? null,
        status,
        rawPayload: input.rawPayload as never,
        startedAt: new Date(),
      },
    });
  }

  private async alreadyProcessed(dedupeKey: string): Promise<boolean> {
    // Redis stores only completed callbacks. Claiming the key before the
    // database work can suppress Twilio's retry if processing later fails.
    try {
      const redisKey = `webhook:processed:${dedupeKey}`;
      if ((await this.redis.client.get(redisKey)) === '1') return true;
    } catch {
      // Redis unavailable: fall through to the durable PostgreSQL record.
    }

    const found = await this.prisma.webhookEvent.findUnique({ where: { dedupeKey } });
    if (!found) return false;

    // Warm Redis when an older durable record is found after a cache miss.
    this.redis.client
      .set(`webhook:processed:${dedupeKey}`, '1', 'EX', DEDUPE_TTL_SECONDS)
      .catch(() => undefined);
    return true;
  }

  private async completeWebhookEvent(
    dedupeKey: string,
    eventType: string,
    twilioSid: string | null,
    payload: Record<string, unknown>,
  ): Promise<void> {
    await this.recordWebhookEvent(dedupeKey, eventType, twilioSid, payload);
    try {
      await this.redis.client.set(`webhook:processed:${dedupeKey}`, '1', 'EX', DEDUPE_TTL_SECONDS);
    } catch {
      // The database record remains the durable deduplication source.
    }
  }

  private async recordWebhookEvent(
    dedupeKey: string,
    eventType: string,
    twilioSid: string | null,
    payload: Record<string, unknown>,
  ): Promise<void> {
    try {
      await this.prisma.webhookEvent.create({
        data: {
          provider: WebhookProvider.TWILIO,
          eventType,
          signatureValid: true,
          twilioSid,
          dedupeKey,
          rawPayload: payload as never,
          processedAt: new Date(),
        },
      });
    } catch (err) {
      this.logger.debug(`Webhook event dedupe race for ${dedupeKey}: ${(err as Error).message}`);
    }
  }
}

// Vapi answers the still-unanswered call as an incoming call to the number it
// imported from Twilio, and asks this API which assistant takes it.
export function agentHandoffTwiml(): string {
  const response = new twilio.twiml.VoiceResponse();
  response.redirect({ method: 'POST' }, VAPI_TWILIO_INBOUND_URL);
  return response.toString();
}

function rejectTwiml(): string {
  const response = new twilio.twiml.VoiceResponse();
  response.reject({ reason: 'busy' });
  return response.toString();
}

function hangupTwiml(message: string): string {
  const response = new twilio.twiml.VoiceResponse();
  response.say({ voice: 'alice' }, message);
  response.hangup();
  return response.toString();
}

function parseDuration(value: string | undefined): number | null {
  if (!value) return null;
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : null;
}

function mapRecordingStatus(value: string): RecordingStatus {
  switch (value) {
    case 'completed':
      return RecordingStatus.COMPLETED;
    case 'absent':
      return RecordingStatus.ABSENT;
    case 'in-progress':
    default:
      return RecordingStatus.IN_PROGRESS;
  }
}

function toCallDto(call: CallWithRecordings) {
  return {
    id: call.id,
    phoneNumberId: call.phoneNumberId,
    twilioCallSid: call.twilioCallSid,
    direction: call.direction,
    from: call.fromE164,
    to: call.toE164,
    selectedCallerId: call.selectedCallerId,
    destination: call.destinationE164,
    status: call.status,
    durationSeconds: call.durationSeconds,
    startedAt: (call.startedAt ?? call.createdAt).toISOString(),
    answeredAt: call.answeredAt?.toISOString() ?? null,
    endedAt: call.endedAt?.toISOString() ?? null,
    ...callOutcomeCodes(call.rawPayload),
    recordings: (call.recordings ?? []).map(toCallRecordingDto),
  };
}

function toCallRecordingDto(recording: CallRecording) {
  return {
    id: recording.id,
    twilioCallSid: recording.twilioCallSid,
    twilioRecordingSid: recording.twilioRecordingSid,
    recordingUrl: recording.recordingUrl,
    status: recording.status,
    durationSeconds: recording.durationSeconds,
    channels: recording.channels,
    source: recording.source,
    track: recording.track,
    contentType: recording.contentType,
    storedAt: recording.storedAt?.toISOString() ?? null,
    startedAt: recording.startedAt?.toISOString() ?? null,
    createdAt: recording.createdAt.toISOString(),
  };
}
