/**
 * Shared contract for the two carrier softphones added on top of the existing
 * FreeSWITCH platform: VoIP.ms (`/voipms/*`) and Telnyx (`/telnyx/*`).
 *
 * Isolation rules, deliberately the same rules the SignalWire module states:
 *
 *  - Every symbol here is prefixed `Pstn` and is additive. Nothing in the Twilio,
 *    BulkVS or SignalWire modules imports this file.
 *  - `provider` is a required field on every request and response DTO. The API
 *    derives it from the URL namespace and enforces it against the database, so
 *    a `voipms` request can never read, dial from or message a Telnyx number.
 *  - Nothing here carries a carrier credential. The browser only ever receives a
 *    short-lived SIP digest for its own device, minted by the existing
 *    softphone device service.
 */

/** The two carriers this module serves. Mirrors the additive Prisma enum members. */
export type PstnProvider = 'VOIPMS' | 'TELNYX';

export const PSTN_PROVIDERS: readonly PstnProvider[] = ['VOIPMS', 'TELNYX'];

/** Lower-case path segment used by both the API namespace and the web routes. */
export function pstnSlug(provider: PstnProvider): 'voipms' | 'telnyx' {
  return provider === 'VOIPMS' ? 'voipms' : 'telnyx';
}

/** Human name. Used in the UI header and in every error sentence. */
export function pstnLabel(provider: PstnProvider): 'VoIP.ms' | 'Telnyx' {
  return provider === 'VOIPMS' ? 'VoIP.ms' : 'Telnyx';
}

// ---------------------------------------------------------------------------
// Health
// ---------------------------------------------------------------------------

/**
 * The verdict vocabulary. It exists because "API authentication succeeded" is not
 * the same claim as "PSTN calls work", and a diagnostic that collapses them is a
 * diagnostic that lies.
 */
export type PstnCheckState =
  | 'ok'
  | 'not_configured'
  | 'configuration_invalid'
  | 'api_unreachable'
  | 'authentication_failed'
  | 'account_issue'
  | 'no_numbers'
  | 'number_not_routed'
  | 'gateway_unregistered'
  | 'messaging_unsupported'
  | 'disabled'
  | 'unknown';

export interface PstnCheck {
  name: string;
  state: PstnCheckState;
  /** One sentence, safe to show a user, containing no credential and no URL secret. */
  detail: string;
  /** Present only when the provider reported a machine-readable code. */
  code?: string | null;
}

export interface PstnHealthDto {
  provider: PstnProvider;
  /** True only when every *required* check is `ok`. */
  healthy: boolean;
  /** The single sentence a dashboard should show. Never implies call success. */
  summary: string;
  checks: PstnCheck[];
  checkedAt: string;
}

// ---------------------------------------------------------------------------
// Numbers
// ---------------------------------------------------------------------------

export interface PstnNumberDto {
  id: string;
  provider: PstnProvider;
  e164: string;
  friendlyName: string | null;
  countryCode: string | null;
  providerNumberId: string | null;
  voice: boolean;
  sms: boolean;
  mms: boolean;
  active: boolean;
  inboundEnabled: boolean;
  outboundEnabled: boolean;
  /** Provider routing detail as reported (VoIP.ms `routing`, Telnyx `connection_id`). */
  providerRouting: string | null;
  lastSyncedAt: string | null;
}

export interface PstnNumberSyncResultDto {
  provider: PstnProvider;
  /** Numbers the provider reported and the API now stores. */
  discovered: number;
  created: number;
  updated: number;
  /** Rows that exist locally but were not in the provider's answer. Never deleted. */
  missingAtProvider: number;
  /** True when the sync could not run and nothing was written. */
  skipped: boolean;
  reason: string | null;
}

// ---------------------------------------------------------------------------
// Calls
// ---------------------------------------------------------------------------

export type PstnCallDirection = 'INBOUND' | 'OUTBOUND';
export type PstnCallStatus =
  | 'INITIATED'
  | 'RINGING'
  | 'ANSWERED'
  | 'HELD'
  | 'COMPLETED'
  | 'BUSY'
  | 'FAILED'
  | 'NO_ANSWER'
  | 'CANCELED';

export interface PstnCallDto {
  id: string;
  provider: PstnProvider;
  direction: PstnCallDirection;
  status: PstnCallStatus;
  fromE164: string;
  toE164: string;
  selectedCallerId: string | null;
  numberId: string | null;
  deviceId: string | null;
  answeringDeviceId: string | null;
  durationSeconds: number | null;
  billableSeconds: number | null;
  hangupCause: string | null;
  sipResponseCode: number | null;
  errorDetail: string | null;
  startedAt: string | null;
  answeredAt: string | null;
  endedAt: string | null;
  hasRecording: boolean;
  recordingReady: boolean;
}

export interface PstnCallPageDto {
  items: PstnCallDto[];
  nextCursor: string | null;
}

export interface PstnPrepareCallInput {
  phoneNumberId: string;
  destinationNumber: string;
  recordCall?: boolean;
}

export interface PstnPrepareCallDto {
  provider: PstnProvider;
  intentId: string;
  numberId: string;
  callerIdE164: string;
  destinationE164: string;
  /** SIP request URI the browser sends the INVITE to. */
  requestUri: string;
  /** Header carrying the intent id; the browser never chooses it. */
  intentHeader: string;
  expiresAt: string;
  recordCall: boolean;
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

export type PstnMessageDirection = 'INBOUND' | 'OUTBOUND';
export type PstnMessageStatus =
  | 'QUEUED'
  | 'SENT'
  | 'DELIVERED'
  | 'FAILED'
  | 'RECEIVED'
  | 'UNDELIVERED';

export interface PstnMessageDto {
  id: string;
  provider: PstnProvider;
  direction: PstnMessageDirection;
  status: PstnMessageStatus;
  fromE164: string;
  toE164: string;
  body: string;
  providerMessageId: string | null;
  numberId: string | null;
  errorDetail: string | null;
  sentAt: string | null;
  receivedAt: string | null;
  createdAt: string;
}

export interface PstnMessagePageDto {
  items: PstnMessageDto[];
  nextCursor: string | null;
}

export interface PstnConversationDto {
  conversationKey: string;
  peerE164: string;
  numberId: string | null;
  numberE164: string | null;
  lastMessage: PstnMessageDto | null;
  unread: number;
  messageCount: number;
}

export interface PstnSendMessageInput {
  phoneNumberId: string;
  toNumber: string;
  body: string;
}

// ---------------------------------------------------------------------------
// Device registration (the browser's SIP identity)
// ---------------------------------------------------------------------------

/**
 * What the portal hands the browser so it can register. This is the *existing*
 * softphone credential mint, re-scoped: the password is short-lived, single
 * purpose and delivered once.
 */
export interface PstnRegistrationDto {
  provider: PstnProvider;
  deviceId: string;
  username: string;
  password: string;
  realm: string;
  /** Always `wss://`; the API refuses to mint for an insecure transport. */
  sipUri: string;
  expiresAt: string;
  iceServers: Array<{ urls: string[]; username?: string; credential?: string }>;
  codecs: string[];
}

// ---------------------------------------------------------------------------
// Realtime payloads (provider-scoped event names, never reusing a Twilio name)
// ---------------------------------------------------------------------------

export interface WsPstnCallEvent {
  provider: PstnProvider;
  callId: string;
  providerCallId: string;
  direction: PstnCallDirection;
  status: PstnCallStatus;
  fromE164: string;
  toE164: string;
  answeringDeviceId: string | null;
  answeredAt: string | null;
  endedAt: string | null;
  durationSeconds: number | null;
  reason: string | null;
}

export interface WsPstnInboundCallEvent {
  provider: PstnProvider;
  callId: string;
  providerCallId: string;
  fromE164: string;
  toE164: string;
  at: string;
}

export interface WsPstnMessageEvent {
  provider: PstnProvider;
  message: PstnMessageDto;
}

export interface WsPstnHealthEvent {
  provider: PstnProvider;
  healthy: boolean;
  summary: string;
  at: string;
}
