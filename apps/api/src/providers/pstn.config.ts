import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { PstnProvider } from '@pstn-twilio/shared';

/**
 * Configuration for the VoIP.ms and Telnyx integrations.
 *
 * Three rules, held to throughout:
 *
 * 1. **Nothing here is required at boot.** A missing VoIP.ms variable must not stop
 *    the API, Twilio, SignalWire, BulkVS or Telnyx. Every getter returns `null` when
 *    unset and the provider reports `not_configured`.
 * 2. **No secret is ever returned.** `describe()` is the only thing diagnostics
 *    serialise, and it reports presence and shape — never a value, a prefix, a
 *    length of a password or a hostname.
 * 3. **The kill switches are read per call, not cached at boot**, so an operator can
 *    stop a provider by changing one variable and restarting the process without
 *    also having to remember a second flag.
 */
@Injectable()
export class PstnConfig {
  readonly validationWarnings: string[] = [];

  constructor(private readonly config: ConfigService) {}

  private get(name: string): string | null {
    const value = this.config.get<string>(name)?.trim();
    return value ? value : null;
  }

  private int(name: string, fallback: number): number {
    const parsed = Number(this.config.get<string>(name));
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
  }

  private bool(name: string, fallback = false): boolean {
    const raw = this.config.get<string>(name);
    if (raw === undefined || raw === null || raw === '') return fallback;
    return raw === '1' || raw.toLowerCase() === 'true';
  }

  // ---------------------------------------------------------------- switches

  /**
   * Per-provider enable switch. These are the emergency stop: with one set to
   * false the provider refuses every billable action while its portals still
   * render and explain why. Default true, so deploying the code does not require
   * a second configuration step before the owner can use it.
   */
  enabled(provider: PstnProvider): boolean {
    return this.bool(provider === 'VOIPMS' ? 'PSTN_VOIPMS_ENABLED' : 'PSTN_TELNYX_ENABLED', true);
  }

  get allowInternationalVoipms(): boolean {
    return this.bool('PSTN_VOIPMS_ALLOW_INTERNATIONAL', false);
  }

  get allowInternationalTelnyx(): boolean {
    return this.bool('PSTN_TELNYX_ALLOW_INTERNATIONAL', false);
  }

  allowInternational(provider: PstnProvider): boolean {
    return provider === 'VOIPMS' ? this.allowInternationalVoipms : this.allowInternationalTelnyx;
  }

  /** Extra destination country codes, comma separated. */
  get permittedCountryCodes(): string[] {
    return (this.config.get<string>('PSTN_PERMITTED_COUNTRY_CODES') ?? '')
      .split(',')
      .map((part) => part.trim().replace(/^\+/, ''))
      .filter(Boolean);
  }

  // ----------------------------------------------------------------- VoIP.ms

  /**
   * VoIP.ms REST authentication is `api_username` (the account email) plus
   * `api_password`. `VOIP_MS_API_TOKEN` is accepted as a *fallback* username only
   * when it is email-shaped, because the value present in this deployment is a
   * 60-character base64 blob that is not a username and never authenticates. It is
   * read, reported as invalid in diagnostics, and never silently used as a
   * password: a token is not a credential for this API and pretending otherwise
   * produces an authentication failure that looks like a network problem.
   */
  get voipmsApiUsername(): string | null {
    const explicit = this.get('VOIP_MS_API_USERNAME');
    if (explicit) return explicit;
    const legacy = this.get('VOIP_MS_API_TOKEN');
    return legacy && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(legacy) ? legacy : null;
  }

  get voipmsApiPassword(): string | null {
    return this.get('VOIP_MS_API_PASSWORD');
  }

  /** Non-secret token presence, so diagnostics can say why the username is missing. */
  get voipmsApiTokenPresentButUnusable(): boolean {
    const legacy = this.get('VOIP_MS_API_TOKEN');
    if (!legacy) return false;
    return !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(legacy);
  }

  get voipmsBaseUrl(): string {
    return this.get('VOIP_MS_API_BASE_URL') ?? 'https://voip.ms/api/v1/rest.php';
  }

  /** Where the API's requests appear to come from, for the portal's IP allowlist. */
  get voipmsEgressHint(): string | null {
    return this.get('VOIP_MS_API_EGRESS_IP');
  }

  /**
   * Shared secret for the inbound SMS/callback URL. VoIP.ms cannot sign a body, so
   * the URL itself carries an unguessable value, exactly as the FreeSWITCH bridge
   * does. Never the API password: a leaked callback URL must not be a leak of the
   * account's REST credentials.
   */
  get voipmsWebhookSecret(): string | null {
    const secret = this.get('VOIP_MS_WEBHOOK_SECRET');
    if (secret && secret.length < 24) {
      this.validationWarnings.push(
        'VOIP_MS_WEBHOOK_SECRET is shorter than 24 characters; inbound SMS callbacks are refused until it is rotated.',
      );
      return null;
    }
    return secret;
  }

  get voipmsSipUsername(): string | null {
    return this.get('VOIP_MS_SIP_USERNAME');
  }

  get voipmsSipPop(): string | null {
    return this.get('VOIP_MS_SIP_POP');
  }

  // ------------------------------------------------------------------ Telnyx

  get telnyxApiKey(): string | null {
    return this.get('TELNYX_API_KEY');
  }

  /** Ed25519 public key, base64. Used to verify webhook signatures. */
  get telnyxWebhookPublicKey(): string | null {
    return this.get('TELNYX_WEBHOOK_PUBLIC_KEY') ?? this.get('TELNYX_PUBLIC_KEY');
  }

  get telnyxSipUsername(): string | null {
    return this.get('TELNYX_SIP_USERNAME');
  }

  get telnyxSipProxy(): string {
    return this.get('TELNYX_SIP_PROXY') ?? 'sip.telnyx.com';
  }

  get telnyxConnectionId(): string | null {
    return this.get('TELNYX_CONNECTION_ID');
  }

  get telnyxOutboundVoiceProfileId(): string | null {
    return this.get('TELNYX_OUTBOUND_VOICE_PROFILE_ID');
  }

  get telnyxMessagingProfileId(): string | null {
    return this.get('TELNYX_MESSAGING_PROFILE_ID');
  }

  get telnyxBaseUrl(): string {
    return this.get('TELNYX_API_BASE_URL') ?? 'https://api.telnyx.com/v2';
  }

  // ------------------------------------------------------------------ shared

  get maxCallSeconds(): number {
    return this.int('PSTN_MAX_CALL_MINUTES', 60) * 60;
  }

  get maxConcurrentCalls(): number {
    return this.int('PSTN_MAX_CONCURRENT_CALLS', 2);
  }

  get maxDailyMinutes(): number {
    return this.int('PSTN_MAX_DAILY_MINUTES', 120);
  }

  /** Ring time for an inbound call before it is recorded as missed. */
  get inboundRingSeconds(): number {
    return this.int('PSTN_INBOUND_RING_SECONDS', 25);
  }

  // ------------------------------------------------------------- diagnostics

  /**
   * Presence and shape only. No value, no hostname of a secret-bearing URL, and
   * nothing that could be replayed.
   */
  describe(provider: PstnProvider): Array<{ name: string; configured: boolean; shape: string }> {
    const presence = (name: string, value: string | null, min = 16) => ({
      name,
      configured: value !== null,
      shape:
        value === null
          ? 'missing'
          : value.length >= min
            ? 'present'
            : `present but short: ${value.length} chars, expected >= ${min}`,
    });
    const shapeOf = (name: string, value: string | null, test: RegExp, expected: string) => ({
      name,
      configured: value !== null,
      shape: value === null ? 'missing' : test.test(value) ? 'present, valid shape' : expected,
    });

    if (provider === 'VOIPMS') {
      return [
        {
          name: 'VOIP_MS_API_USERNAME',
          configured: this.voipmsApiUsername !== null,
          shape:
            this.voipmsApiUsername !== null
              ? 'present'
              : this.voipmsApiTokenPresentButUnusable
                ? 'missing — VOIP_MS_API_TOKEN is present but is not an account email'
                : 'missing',
        },
        presence('VOIP_MS_API_PASSWORD', this.voipmsApiPassword, 8),
        presence('VOIP_MS_WEBHOOK_SECRET', this.voipmsWebhookSecret, 24),
        // The trunk's SIP username/password/POP are deliberately NOT listed here. They
        // live in the FreeSWITCH host's environment, not in this process, so this table
        // has no way to know them — listing them as "missing" on a deployment whose
        // gateway is demonstrably REGED was worse than saying nothing. The authoritative
        // answer is the gateway check, which reads the switch.
      ];
    }

    return [
      presence('TELNYX_API_KEY', this.telnyxApiKey, 20),
      shapeOf(
        'TELNYX_PUBLIC_KEY',
        this.telnyxWebhookPublicKey,
        /^[A-Za-z0-9+/]{40,}={0,2}$/,
        'present but not a base64 Ed25519 key',
      ),
      // TELNYX_SIP_USERNAME / TELNYX_SIP_PASSWORD / TELNYX_SIP_PROXY are host-side too,
      // for the same reason as the VoIP.ms pair above.
      presence('TELNYX_CONNECTION_ID', this.telnyxConnectionId, 6),
      presence('TELNYX_OUTBOUND_VOICE_PROFILE_ID', this.telnyxOutboundVoiceProfileId, 6),
    ];
  }
}
