import type { SoftphoneDialCheckDto } from '@pstn-twilio/shared';

/**
 * The provider seam.
 *
 * Two *different* kinds of provider are modelled here, on purpose:
 *
 *   - a **media/call-control provider** (FreeSWITCH) owns registration, media,
 *     DTLS-SRTP, ICE, recording and the dialplan;
 *   - a **carrier** (BulkVS) owns trunking and PSTN termination.
 *
 * They are separate because their failures are separate: a BulkVS outage leaves
 * browser registration working, and a FreeSWITCH outage leaves nothing working. A
 * single "telephony provider" abstraction would hide precisely the distinction an
 * operator needs during an incident.
 */

export type TelephonyProviderId = 'FREESWITCH' | 'BULKVS' | 'SIGNALWIRE';

export interface ProviderCapabilities {
  /** Destination classes this provider can actually terminate. */
  destinations: Array<'nanpa' | 'international' | 'emergency'>;
  codecs: string[];
  /** DTMF transports the provider documents. */
  dtmf: Array<'rfc2833' | 'inband' | 'sip-info'>;
  /** SIP transports the provider documents for its trunk. */
  transport: Array<'udp' | 'tcp' | 'tls'>;
  recording: boolean;
  stirShaken: boolean;
  e911: boolean;
  /** Whether callers can be put on hold with a re-INVITE. */
  hold: boolean;
  transfer: Array<'blind' | 'attended'>;
}

export interface ProviderHealth {
  configured: boolean;
  reachable: boolean;
  detail: string;
  observedAt: string;
}

export interface CallerIdCheck {
  valid: boolean;
  reason?: 'not-owned' | 'not-active' | 'not-voice-capable' | 'unsupported-format';
  message: string;
}

export interface TelephonyProvider {
  readonly id: TelephonyProviderId;
  readonly capabilities: ProviderCapabilities;
  isConfigured(): boolean;
  health(): Promise<ProviderHealth>;
  /** Normalises a destination and decides whether this provider may terminate it. */
  checkDestination(raw: string): SoftphoneDialCheckDto;
  /** Refuses a caller ID this provider will not accept, without guessing. */
  validateCallerId(e164: string): Promise<CallerIdCheck>;
}
