/**
 * Contracts for the SignalWire platform (`/signalwire/*`).
 *
 * This is a THIRD, independent calling stack. Nothing here is shared with, extends or
 * replaces a Twilio or a FreeSWITCH + BulkVS type: every name carries the `Signalwire`
 * prefix so a symbol from this file can never shadow one from `../softphone` or `../dto`.
 */

export const SIGNALWIRE_PROVIDER = 'SIGNALWIRE' as const;
export type SignalwireProviderId = typeof SIGNALWIRE_PROVIDER;

/** Authoritative lifecycle of one SignalWire call (see `call-state.ts`). */
export type SignalwireCallStatus =
  | 'CREATED'
  | 'AUTHORIZED'
  | 'INITIATED'
  | 'RINGING'
  | 'EARLY_MEDIA'
  | 'IN_PROGRESS'
  | 'ON_HOLD'
  | 'COMPLETED'
  | 'BUSY'
  | 'FAILED'
  | 'NO_ANSWER'
  | 'CANCELED'
  | 'REJECTED';

export type SignalwireCallDirection = 'OUTBOUND' | 'INBOUND';

/**
 * Who reported a state change. Ordered by authority in `call-state.ts`: the switch's
 * CDR outranks a live switch event, which outranks the API's own bookkeeping, which
 * outranks what a browser says about itself.
 */
export type SignalwireEventSource =
  | 'CDR'
  | 'FREESWITCH'
  | 'PROVIDER'
  | 'WATCHDOG'
  | 'API'
  | 'DEVICE';

/** Readiness gate vocabulary. Nothing is VERIFIED by configuration alone. */
export type SignalwireGateStatus =
  | 'NOT STARTED'
  | 'BLOCKED'
  | 'PARTIAL'
  | 'VERIFIED'
  | 'NOT APPLICABLE';

/** A health check's honest verdict. `unknown` is never rendered as green. */
export type SignalwireCheckState = 'pass' | 'fail' | 'warn' | 'unknown' | 'not_configured';

export interface SignalwireCheckDto {
  name: string;
  state: SignalwireCheckState;
  detail: string;
  observedAt: string | null;
}

export type SignalwireDialReason =
  | 'empty'
  | 'unparseable'
  | 'sip_uri_not_allowed'
  | 'emergency_blocked'
  | 'premium_rate_blocked'
  | 'service_code_blocked'
  | 'short_code_blocked'
  | 'international_blocked'
  | 'nanpa_territory_blocked'
  | 'invalid_nanpa';

export type SignalwireDestinationClass =
  | 'nanpa'
  | 'emergency'
  | 'premium'
  | 'service'
  | 'international'
  | 'unknown';

export interface SignalwireDialCheckDto {
  raw: string;
  /** E.164 when the input could be read as a number, even if refused. */
  normalized: string | null;
  allowed: boolean;
  reason: SignalwireDialReason | null;
  message: string;
  destinationClass: SignalwireDestinationClass;
}

export interface SignalwireUserDto {
  id: string;
  email: string;
  role: string;
}

export interface SignalwireSettingsDto {
  doNotDisturb: boolean;
  ringSeconds: number;
  defaultCallerIdId: string | null;
  /** Read-only until a consent policy is approved: the API refuses to set it true. */
  recordingEnabled: boolean;
  /** Read-only until an inbound DID exists. */
  voicemailEnabled: boolean;
}

export type SignalwireCallerIdKind = 'PURCHASED' | 'VERIFIED';

export interface SignalwireCallerIdDto {
  id: string;
  e164: string;
  label: string | null;
  kind: SignalwireCallerIdKind;
  /**
   * The STIR/SHAKEN level SignalWire documents for this kind of number. It is what the
   * documentation says to expect, not a measured result: `C` for a purchased number
   * until the account is vetted, `B` for a verified caller ID.
   */
  documentedAttestation: 'A' | 'B' | 'C' | 'unknown';
  active: boolean;
  /** True when a FreeSWITCH gateway is configured to send as this number. */
  gatewayConfigured: boolean;
}

export interface SignalwireDeviceDto {
  id: string;
  name: string;
  platform: string | null;
  linkState: string | null;
  createdAt: string;
  lastSeenAt: string;
  lastRegisteredAt: string | null;
  revokedAt: string | null;
}

export interface SignalwireIceServerDto {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface SignalwireDeviceConfigDto {
  provider: SignalwireProviderId;
  wssUrl: string;
  /** The SIP domain the browser registers into (FreeSWITCH's realm). */
  sipDomain: string;
  iceServers: SignalwireIceServerDto[];
  /** When the TURN credential inside `iceServers` stops working. */
  iceServersExpireAt: string | null;
  /** Ordered preference the browser applies to its offer. */
  codecPreferences: string[];
  /** Offered `Session-Expires`. FreeSWITCH refuses anything under 120 with 422. */
  sessionTimerSeconds: number;
  registerExpiresSeconds: number;
  /** DTMF method the switch negotiates with the browser. */
  dtmf: 'rfc2833';
}

export interface SignalwireCredentialDto {
  username: string;
  /** The only copy. Never persisted by the client beyond the SIP stack's memory. */
  password: string;
  realm: string;
  wssUrl: string;
  expiresAt: string;
  registrationExpirySeconds: number;
}

export type SignalwireIntentKind = 'pstn' | 'echo';

export interface SignalwireCallIntentDto {
  intentId: string;
  kind: SignalwireIntentKind;
  deviceId: string;
  destinationE164: string | null;
  callerIdId: string | null;
  callerIdE164: string | null;
  expiresAt: string;
  /** The Request-URI the browser must INVITE. The switch re-checks it against the intent. */
  sipTarget: string;
}

export type SignalwireOutcomeCategory =
  | 'completed'
  | 'invalid_destination'
  | 'busy'
  | 'rejected'
  | 'no_answer'
  | 'canceled'
  | 'carrier_unavailable'
  | 'account_restriction'
  | 'caller_id_rejected'
  | 'auth_failure'
  | 'policy_refused'
  | 'media_failure'
  | 'network_failure'
  | 'unknown';

export interface SignalwireOutcomeDto {
  category: SignalwireOutcomeCategory;
  title: string;
  detail: string;
}

export interface SignalwireCallDto {
  id: string;
  provider: SignalwireProviderId;
  direction: SignalwireCallDirection;
  status: SignalwireCallStatus;
  /** Who set the current status: `CDR` is the switch's final record; `DEVICE` is only the browser's word. */
  statusSource: SignalwireEventSource;
  fromE164: string | null;
  toE164: string | null;
  callerIdE164: string | null;
  destinationE164: string | null;
  deviceId: string | null;
  createdAt: string;
  startedAt: string | null;
  answeredAt: string | null;
  endedAt: string | null;
  durationSeconds: number | null;
  billableSeconds: number | null;
  hangupCause: string | null;
  sipResponseCode: number | null;
  outcome: SignalwireOutcomeDto | null;
  codecBrowser: string | null;
  codecCarrier: string | null;
  /** Only when SignalWire has reported it. Never estimated. */
  providerCost: string | null;
  providerCurrency: string | null;
  reconciliationStatus: string;
}

export interface SignalwireCallPageDto {
  items: SignalwireCallDto[];
  nextCursor: string | null;
}

export interface SignalwireRecordingDto {
  id: string;
  callId: string | null;
  status: string;
  durationSeconds: number | null;
  contentType: string | null;
  sizeBytes: number | null;
  createdAt: string;
  storedAt: string | null;
  deleteAfter: string | null;
}

export interface SignalwireContactDto {
  id: string;
  name: string;
  e164: string;
  notes: string | null;
  createdAt: string;
}

export interface SignalwireBlockedNumberDto {
  e164: string;
  createdAt: string;
}

export interface SignalwireSuppressionDto {
  e164: string;
  reason: string;
  createdAt: string;
}

export interface SignalwirePlatformDto {
  /** `SIGNALWIRE_PLATFORM_ENABLED` on the API. */
  enabled: boolean;
  /** WSS URL + realm + directory secret are configured (says nothing about reachability). */
  sipConfigured: boolean;
  /** At least one active caller ID with a gateway. Not proof that the gateway works. */
  carrierConfigured: boolean;
  inboundAvailable: boolean;
  recordingAvailable: boolean;
  wssUrl: string | null;
  sipDomain: string | null;
}

export interface SignalwireBootstrapDto {
  provider: SignalwireProviderId;
  user: SignalwireUserDto;
  platform: SignalwirePlatformDto;
  settings: SignalwireSettingsDto;
  callerIds: SignalwireCallerIdDto[];
  devices: SignalwireDeviceDto[];
  limits: {
    maxCallSeconds: number;
    maxConcurrentCalls: number;
    dailyCallLimit: number;
    intentTtlSeconds: number;
  };
  policy: {
    destinations: string;
    emergency: string;
    international: string;
  };
  readiness: {
    canRegister: boolean;
    canCallPstn: boolean;
    blockers: string[];
  };
}

export interface SignalwireComponentDto {
  component: string;
  state: SignalwireCheckState;
  detail: string | null;
  observedAt: string | null;
}

export interface SignalwireConfigShapeDto {
  name: string;
  configured: boolean;
  shape: string;
}

export interface SignalwireDiagnosticsDto {
  generatedAt: string;
  provider: SignalwireProviderId;
  checks: SignalwireCheckDto[];
  components: SignalwireComponentDto[];
  config: SignalwireConfigShapeDto[];
  recentFailures: SignalwireCallDto[];
}

export interface SignalwireAccountReadinessDto {
  checkedAt: string;
  reachable: boolean;
  error: string | null;
  account: { status: string | null; type: string | null } | null;
  sipDomain: string | null;
  defaultCodecs: string[];
  defaultEncryption: string | null;
  sipCredentialCount: number | null;
  phoneNumberCount: number | null;
  verifiedCallerIds: { id: string; maskedNumber: string; verified: boolean }[];
  tokenPermissions: string[] | null;
  /** SignalWire's balance API accepts only a Personal Access Token, which this API does not hold. */
  balanceReadable: false;
  notes: string[];
}

/** What a browser may report about its own call. Low authority: see `call-state.ts`. */
export type SignalwireDeviceCallEvent =
  | 'invite_sent'
  | 'ringing'
  | 'early_media'
  | 'answered'
  | 'hold'
  | 'unhold'
  | 'dtmf'
  | 'ended'
  | 'failed'
  | 'media_stats';

export interface SignalwireDeviceCallReport {
  intentId: string;
  deviceId: string;
  event: SignalwireDeviceCallEvent;
  sipCode?: number;
  reason?: string;
  /** Compact getStats() summary (no SDP, no IPs). */
  media?: SignalwireMediaSummary;
}

export interface SignalwireMediaSummary {
  iceState: string | null;
  dtlsState: string | null;
  selectedCandidateType: string | null;
  selectedProtocol: string | null;
  codec: string | null;
  packetsSent: number | null;
  packetsReceived: number | null;
  packetsLost: number | null;
  jitterMs: number | null;
  roundTripMs: number | null;
  /**
   * Audio PRESENCE per direction, never content: the RMS level (0–1) over the whole call
   * and how many seconds of audio flowed. Speech is roughly 0.01–0.3; a dead microphone or
   * a silent line stays near 0. Optional: older clients do not send them.
   */
  audioInLevel?: number | null;
  audioInSeconds?: number | null;
  audioOutLevel?: number | null;
  audioOutSeconds?: number | null;
  /** Share of received audio the browser had to conceal (loss/late packets), percent. */
  concealedPercent?: number | null;
}

/** Realtime event names on the `/signalwire` Socket.IO namespace. */
export const SIGNALWIRE_EVENTS = {
  deviceRegistered: 'signalwire.device.registered',
  deviceUnregistered: 'signalwire.device.unregistered',
  callInitiated: 'signalwire.call.initiated',
  callRinging: 'signalwire.call.ringing',
  callAnswered: 'signalwire.call.answered',
  callEnded: 'signalwire.call.ended',
  callFailed: 'signalwire.call.failed',
  callUpdated: 'signalwire.call.updated',
  recordingReady: 'signalwire.recording.ready',
  voicemailReceived: 'signalwire.voicemail.received',
  healthChanged: 'signalwire.health.changed',
} as const;

export type SignalwireEventName = (typeof SIGNALWIRE_EVENTS)[keyof typeof SIGNALWIRE_EVENTS];
