/**
 * Contracts for the independent FreeSWITCH + BulkVS softphone platform.
 *
 * These types are shared by the API (`apps/api/src/softphone`) and the portal
 * (`apps/web/src/softphone`). They are deliberately separate from the Twilio DTOs
 * in `../dto/`: the two providers have different identifiers, different call
 * states and different error vocabularies, and merging them would put the new
 * provider's shape into the Twilio contract.
 */

// ---------------------------------------------------------------------------
// Identifiers and vocabulary
// ---------------------------------------------------------------------------

/** The provider that produced a record. Mirrors the Prisma `TelephonyProvider`. */
export type TelephonyProviderId = 'FREESWITCH' | 'BULKVS' | 'SIGNALWIRE';

/**
 * Device (link) state. This axis describes the SIP/WSS connection and is
 * INDEPENDENT of the call state: losing signalling during a call must not change
 * what the call is doing.
 */
export const SOFTPHONE_LINK_STATES = [
  'disabled',
  'idle',
  'connecting',
  'registering',
  'registered',
  'reconnecting',
  'auth-failed',
  'network-unavailable',
  'media-unavailable',
  'manual-reconnect-required',
] as const;
export type SoftphoneLinkState = (typeof SOFTPHONE_LINK_STATES)[number];

/**
 * Call state. Ordered by progress up to `answered`; everything from `ending`
 * onwards is terminal-ish. `'active'` is deliberately absent — it is not a
 * synonym for answered and the brief forbids conflating them.
 */
export const SOFTPHONE_CALL_STATES = [
  'none',
  'preparing',
  'calling',
  'ringing',
  'connecting',
  'answered',
  'held',
  'reconnecting',
  'ending',
  'completed',
  'failed',
  'busy',
  'no-answer',
  'canceled',
  'declined',
] as const;
export type SoftphoneCallState = (typeof SOFTPHONE_CALL_STATES)[number];

/** Persisted call status, mirroring the Prisma `SoftphoneCallStatus` enum. */
export const SOFTPHONE_CALL_STATUSES = [
  'INITIATED',
  'RINGING',
  'ANSWERED',
  'HELD',
  'COMPLETED',
  'BUSY',
  'FAILED',
  'NO_ANSWER',
  'CANCELED',
] as const;
export type SoftphoneCallStatus = (typeof SOFTPHONE_CALL_STATUSES)[number];

/** Monotonic rank per status. A writer with a lower rank than the stored row is
 *  ignored, so a late failure callback cannot un-answer a call. */
export const SOFTPHONE_STATUS_RANK: Record<SoftphoneCallStatus, number> = {
  INITIATED: 1,
  RINGING: 2,
  ANSWERED: 3,
  HELD: 3,
  COMPLETED: 4,
  BUSY: 4,
  FAILED: 4,
  NO_ANSWER: 4,
  CANCELED: 4,
};

export function isTerminalSoftphoneStatus(status: SoftphoneCallStatus): boolean {
  return SOFTPHONE_STATUS_RANK[status] >= 4;
}

/**
 * Reasons the dialer refuses a destination. Every one has a distinct, readable
 * message; the portal must never collapse them into "call failed".
 */
export const SOFTPHONE_DIAL_REASONS = [
  'empty',
  'unparseable',
  'emergency_not_supported',
  'premium_rate_blocked',
  'unsupported_destination_country',
  'invalid_nanpa',
  'carrier_unsupported',
  'caller_id_not_owned',
  'number_not_active',
  'number_outbound_disabled',
  'not_authorized',
  'daily_limit_reached',
  'concurrent_limit_reached',
  'intent_rejected',
  'bridge_unavailable',
] as const;
export type SoftphoneDialReason = (typeof SOFTPHONE_DIAL_REASONS)[number];

// ---------------------------------------------------------------------------
// Bootstrap / settings / numbers
// ---------------------------------------------------------------------------

export interface SoftphoneNumberDto {
  id: string;
  provider: 'BULKVS';
  phoneNumberE164: string;
  friendlyName: string | null;
  countryCode: string | null;
  capabilitiesVoice: boolean;
  /** False until messaging is separately provisioned. The portal must not offer it. */
  capabilitiesSms: boolean;
  e911Enabled: boolean;
  stirShakenEnabled: boolean;
  recordingPolicy: 'off' | 'inbound' | 'outbound' | 'both';
  inboundEnabled: boolean;
  outboundEnabled: boolean;
  active: boolean;
}

export interface SoftphoneSettingsDto {
  enabled: boolean;
  ringSeconds: number;
  doNotDisturb: boolean;
  doNotDisturbUntil: string | null;
  voicemailEnabled: boolean;
  voicemailMaxSeconds: number;
  maxConcurrentCalls: number;
  maxCallMinutes: number;
  maxDailyMinutes: number;
  deviceLimit: number;
  recordingEnabled: boolean;
}

export interface SoftphoneDeviceDto {
  id: string;
  name: string;
  platform: string | null;
  linkState: SoftphoneLinkState | null;
  lastSeenAt: string;
  lastRegisteredAt: string | null;
  revokedAt: string | null;
  /** The live credential's expiry, or null when none is live. */
  credentialExpiresAt: string | null;
}

export interface SoftphoneIceServerDto {
  urls: string | string[];
  username?: string;
  credential?: string;
}

/** Everything the browser needs to bring the SIP link up. Never contains a secret
 *  that outlives `credentialExpiresAt`. */
export interface SoftphoneRegistrationDto {
  deviceId: string;
  username: string;
  /**
   * Delivered exactly once, in this response, over HTTPS. It is not stored in
   * plaintext server-side and is never returned again.
   */
  password: string;
  realm: string;
  wssUrl: string;
  expiresAt: string;
  /** Preferred codec order, PCMU first: BulkVS documents G.711u and no Opus. */
  codecPreferences: string[];
  iceServers: SoftphoneIceServerDto[];
  /** How long the TURN allocation credentials above remain valid. */
  iceCredentialTtlSeconds: number;
  registrationExpirySeconds: number;
  /** Application-level keepalive cadence for tab-throttled browsers. */
  keepaliveSeconds: number;
}

export interface SoftphoneBootstrapDto {
  /** False when the operator has not finished configuring the server or carrier. */
  ready: boolean;
  /**
   * True when this device may register even though `ready` may be false: the server is
   * enabled, has a WSS URL, and the account has softphone access. Registration and an
   * echo test need no phone number; only placing a call does. Older APIs omit it, in
   * which case clients fall back to `ready`.
   */
  registrationReady?: boolean;
  /** Human-readable reasons `ready` is false. Never contains a secret or a host. */
  blockedBy: string[];
  settings: SoftphoneSettingsDto;
  numbers: SoftphoneNumberDto[];
  devices: SoftphoneDeviceDto[];
  /** Present only when the server side is configured enough to register. */
  registration: SoftphoneRegistrationDto | null;
  /** Emergency calling is not offered. The UI must show this verbatim. */
  emergencyNotice: string;
  /** Destinations the platform will accept, for the dialer's inline hint. */
  dialingScope: 'nanpa';
  providerLabel: string;
}

// ---------------------------------------------------------------------------
// Outbound authorization
// ---------------------------------------------------------------------------

export interface SoftphonePrepareOutboundInput {
  phoneNumberId: string;
  destinationNumber: string;
  recordCall?: boolean;
}

export interface SoftphoneOutboundPreparationDto {
  intentId: string;
  phoneNumberId: string;
  callerIdE164: string;
  destinationE164: string;
  /** The SIP URI the browser must place the call to, e.g. `sip:12125550199@softphone.internal`. */
  requestUri: string;
  /** FreeSWITCH channel variables the dialplan insists on; echoed for diagnostics. */
  expiresAt: string;
  recordCall: boolean;
}

export interface SoftphoneDialCheckDto {
  raw: string;
  normalized: string | null;
  allowed: boolean;
  reason: SoftphoneDialReason | null;
  /** Why, in one sentence, safe to show a user. */
  message: string;
  destinationClass: 'nanpa' | 'emergency' | 'premium' | 'international' | 'unknown';
}

// ---------------------------------------------------------------------------
// Calls
// ---------------------------------------------------------------------------

export interface SoftphoneCallDto {
  id: string;
  provider: 'FREESWITCH';
  providerCallId: string;
  direction: 'INBOUND' | 'OUTBOUND';
  status: SoftphoneCallStatus;
  fromE164: string;
  toE164: string;
  destinationE164: string | null;
  selectedCallerId: string | null;
  deviceId: string | null;
  answeringDeviceId: string | null;
  handledBy: string | null;
  hangupCause: string | null;
  sipResponseCode: number | null;
  errorDetail: string | null;
  durationSeconds: number | null;
  billableSeconds: number | null;
  startedAt: string | null;
  answeredAt: string | null;
  endedAt: string | null;
  createdAt: string;
  phoneNumberId: string | null;
  /** True when the conversation was recorded and the audio exists in storage. */
  hasRecording: boolean;
  /** False until the recording has been uploaded and verified. */
  recordingReady: boolean;
  /** One readable sentence explaining a non-completed call. */
  outcomeNotice: string | null;
}

export interface SoftphoneInboundCallDto {
  callId: string;
  providerCallId: string;
  fromE164: string;
  toE164: string;
  callerName: string | null;
  receivedAt: string;
  /** E.164 the call may be answered on, i.e. this device's SIP user. */
  requestUri: string;
}

export interface SoftphoneCallPageDto {
  items: SoftphoneCallDto[];
  nextCursor: string | null;
}

// ---------------------------------------------------------------------------
// Recordings and voicemail
// ---------------------------------------------------------------------------

export interface SoftphoneRecordingDto {
  id: string;
  callId: string | null;
  kind: 'call' | 'voicemail';
  status: 'IN_PROGRESS' | 'COMPLETED' | 'ABSENT' | 'FAILED';
  channels: number;
  durationSeconds: number | null;
  sizeBytes: number | null;
  contentType: string | null;
  /** True only when the audio is in R2 and verified. */
  playable: boolean;
  heardAt: string | null;
  createdAt: string;
}

export interface SoftphoneVoicemailDto extends SoftphoneRecordingDto {
  kind: 'voicemail';
  fromE164: string;
  toE164: string;
  callerName: string | null;
}

// ---------------------------------------------------------------------------
// Diagnostics
// ---------------------------------------------------------------------------

export const SOFTPHONE_DIAGNOSTIC_STATES = ['ok', 'degraded', 'down', 'not-configured'] as const;
export type SoftphoneDiagnosticState = (typeof SOFTPHONE_DIAGNOSTIC_STATES)[number];

export interface SoftphoneDiagnosticCheckDto {
  id: string;
  label: string;
  state: SoftphoneDiagnosticState;
  detail: string;
  /** Whether this check gates calling, as opposed to merely being interesting. */
  gates: 'calling' | 'inbound' | 'recording' | 'none';
  observedAt: string;
}

export interface SoftphoneDiagnosticsDto {
  /** Liveness of the softphone module, not of calling. */
  module: 'ok' | 'disabled';
  /** True only when every check that gates calling is `ok`. */
  callingOperational: boolean;
  /** True only when every check that gates inbound is `ok`. */
  inboundOperational: boolean;
  checks: SoftphoneDiagnosticCheckDto[];
  /** Configuration shape only: presence and format, never a value. */
  config: Array<{ name: string; configured: boolean; shape: string; note?: string }>;
  generatedAt: string;
}

// ---------------------------------------------------------------------------
// Provider status (the "provider configuration status" panel)
// ---------------------------------------------------------------------------

export interface SoftphoneProviderStatusDto {
  mediaServer: {
    provider: 'FREESWITCH';
    configured: boolean;
    reachable: boolean;
    version: string | null;
    gatewayState: string | null;
    registrations: number | null;
    activeCalls: number | null;
    detail: string;
  };
  carrier: {
    provider: 'BULKVS';
    configured: boolean;
    reachable: boolean;
    destinations: 'NANPA (US/Canada)';
    codecs: string[];
    signallingTransport: string;
    stirShaken: 'not-configured' | 'self-signed' | 'hosted-signing';
    detail: string;
  };
  turn: {
    configured: boolean;
    reachable: boolean;
    urls: string[];
    detail: string;
  };
  emergency: {
    supported: false;
    detail: string;
  };
}

// ---------------------------------------------------------------------------
// WebSocket event payloads (server -> client). Names live in `events/index.ts`.
// ---------------------------------------------------------------------------

export interface WsSoftphoneCallEvent {
  provider: 'FREESWITCH';
  callId: string;
  providerCallId: string;
  direction: 'INBOUND' | 'OUTBOUND';
  status: SoftphoneCallStatus;
  fromE164: string;
  toE164: string;
  /** Which device answered, when the call was picked up at all. */
  answeringDeviceId?: string | null;
  answeredAt?: string | null;
  endedAt?: string | null;
  durationSeconds?: number | null;
  reason?: string | null;
}

export interface WsSoftphoneDeviceEvent {
  deviceId: string;
  linkState: SoftphoneLinkState;
  sipUsername: string;
  at: string;
}

export interface WsSoftphoneSyncEvent {
  kinds: Array<'calls' | 'recordings' | 'voicemail' | 'settings' | 'numbers' | 'devices'>;
}
