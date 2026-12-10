import type {
  AiCallDto,
  CallDto,
  EmailFinderFindDto,
  PhoneNumberDto,
  SmsMessageDto,
  WhatsAppThreadDto,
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
  /** One WhatsApp thread moved on the A20e (a DM sent, a reply, a refusal). */
  WHATSAPP_PROGRESS: 'whatsapp.progress',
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

  // server → client, the two carrier softphones served by the same FreeSWITCH.
  // Provider-prefixed for the same reason the softphone ones are namespaced: a
  // listener written for one provider can never receive another provider's payload,
  // and neither can it accidentally receive a Twilio event.
  VOIPMS_CALL_INBOUND: 'voipms.call.inbound',
  VOIPMS_CALL_UPDATED: 'voipms.call.updated',
  VOIPMS_MESSAGE_RECEIVED: 'voipms.message.received',
  VOIPMS_MESSAGE_SENT: 'voipms.message.sent',
  VOIPMS_HEALTH_UPDATED: 'voipms.health.updated',

  TELNYX_CALL_INBOUND: 'telnyx.call.inbound',
  TELNYX_CALL_UPDATED: 'telnyx.call.updated',
  TELNYX_MESSAGE_RECEIVED: 'telnyx.message.received',
  TELNYX_MESSAGE_SENT: 'telnyx.message.sent',
  TELNYX_HEALTH_UPDATED: 'telnyx.health.updated',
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

export interface WsWhatsAppProgressEvent {
  spreadsheetId: string;
  sheetTitle: string;
  thread: WhatsAppThreadDto;
  /** What the run's owner should read at a glance: "sent", "replied", … */
  summary: string;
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
