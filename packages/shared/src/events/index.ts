import type {
  AiCallDto,
  CallDto,
  EmailFinderFindDto,
  PhoneNumberDto,
  SmsMessageDto,
} from '../dto/index';
import type {
  WsSoftphoneCallEvent,
  WsSoftphoneDeviceEvent,
  WsSoftphoneSyncEvent,
} from '../softphone/index';

export const WS_EVENTS = {
  // server → client
  NUMBER_CREATED: 'number.created',
  NUMBER_UPDATED: 'number.updated',
  NUMBER_DELETED: 'number.deleted',
  SMS_RECEIVED: 'sms.received',
  SMS_SENT: 'sms.sent',
  SMS_STATUS_UPDATED: 'sms.status.updated',
  CALL_INBOUND_RINGING: 'call.inbound.ringing',
  CALL_OUTBOUND_STARTED: 'call.outbound.started',
  CALL_STATUS_UPDATED: 'call.status.updated',
  AI_CALL_UPDATED: 'ai-call.updated',
  EMAIL_FINDER_FOUND: 'email-finder.found',
  VOICE_APP_SYNC: 'voice-app.sync',
  VOICE_APP_CALL_ANSWERED: 'voice-app.call-answered',
  TWILIO_WEBHOOK_ERROR: 'twilio.webhook.error',
  SYSTEM_HEALTH_CHANGED: 'system.health.changed',

  // client → server
  CLIENT_PRESENCE: 'client.presence',
  VOICE_DEVICE_READY: 'voice.device.ready',
  VOICE_DEVICE_UNAVAILABLE: 'voice.device.unavailable',

  // server → client, FreeSWITCH + BulkVS softphone.
  // A separate namespace on purpose: these never share a name with a Twilio
  // event, so a listener written for one provider cannot silently receive the
  // other provider's payloads.
  SOFTPHONE_DEVICE_STATUS: 'softphone.device.status',
  SOFTPHONE_CALL_INBOUND: 'softphone.call.inbound',
  SOFTPHONE_CALL_UPDATED: 'softphone.call.updated',
  SOFTPHONE_SYNC: 'softphone.sync',
} as const;

export type WsEvent = (typeof WS_EVENTS)[keyof typeof WS_EVENTS];

export interface WsNumberEvent {
  number: PhoneNumberDto;
}

export interface WsSmsEvent {
  numberId: string;
  message: SmsMessageDto;
}

export interface WsCallEvent {
  numberId: string | null;
  call: CallDto;
}

export interface WsTwilioWebhookErrorEvent {
  endpoint: string;
  reason: string;
  twilioSid?: string;
}

export interface WsAiCallEvent {
  aiCall: AiCallDto;
}

export interface WsEmailFinderFoundEvent {
  find: EmailFinderFindDto;
}

export interface WsSystemHealthEvent {
  status: 'ok' | 'degraded' | 'down';
  changedCheck: string;
  message?: string;
}

export interface WsSoftphoneEventMap {
  [WS_EVENTS.SOFTPHONE_DEVICE_STATUS]: WsSoftphoneDeviceEvent;
  [WS_EVENTS.SOFTPHONE_CALL_INBOUND]: WsSoftphoneCallEvent;
  [WS_EVENTS.SOFTPHONE_CALL_UPDATED]: WsSoftphoneCallEvent;
  [WS_EVENTS.SOFTPHONE_SYNC]: WsSoftphoneSyncEvent;
}
