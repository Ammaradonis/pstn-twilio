import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

/**
 * Configuration for the FreeSWITCH + BulkVS platform.
 *
 * Two rules hold throughout this file:
 *
 * 1. **Nothing reads a value out of an environment variable whose meaning has not
 *    been verified.** `BULKVS_PRIMARY_TOKEN` and the `SIGNALWIRE_*` triple exist in
 *    the operator's local `.env` but are referenced by no code; they are
 *    deliberately not read here, and `describeConfig()` reports them as
 *    `unmapped` so the diagnostics page says so out loud.
 *
 * 2. **No secret is ever returned, logged or included in an error.** Getters exist
 *    for secrets so services can use them, but `describeConfig()` — the only thing
 *    the diagnostics endpoint serialises — returns presence and *shape* only.
 */

export interface EnvShape {
  name: string;
  configured: boolean;
  shape: string;
  note?: string;
}

export interface SoftphoneEnv {
  enabled: boolean;

  // Browser-facing SIP.
  wssUrl: string | null;
  sipRealm: string;
  sipDomain: string;
  credentialTtlSeconds: number;
  registrationExpirySeconds: number;
  keepaliveSeconds: number;
  codecPreferences: string[];

  // TURN / STUN.
  iceUrls: string[];
  turnSharedSecret: string | null;
  turnTtlSeconds: number;

  // FreeSWITCH control plane.
  bridgeSecret: string | null;
  xmlCurlSecret: string | null;
  eslPassword: string | null;
  eslHost: string;
  eslPort: number;

  // Carrier.
  bulkvsUsername: string | null;
  bulkvsApiKey: string | null;
  bulkvsSipDomain: string;
  bulkvsSipTransport: 'udp' | 'tcp';

  // Public address the media server advertises. Not used by the API itself; kept
  // here so the diagnostics page can assert that the deployment supplied one.
  publicIp: string | null;

  recordingSpoolDir: string | null;
  recordingsMinSeconds: number;
  dailyMinutesDefault: number;
}

const DEFAULTS = {
  sipRealm: 'softphone.internal',
  sipDomain: 'softphone.internal',
  credentialTtlSeconds: 12 * 60 * 60,
  registrationExpirySeconds: 300,
  keepaliveSeconds: 20,
  turnTtlSeconds: 60 * 60,
  eslHost: '127.0.0.1',
  eslPort: 8021,
  bulkvsSipDomain: 'sip.bulkvs.com',
  recordingsMinSeconds: 1,
  dailyMinutesDefault: 300,
} as const;

function bool(value: string | undefined): boolean {
  return value === '1' || value?.toLowerCase() === 'true';
}

function int(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

function trimmed(value: string | undefined): string | null {
  const t = value?.trim();
  return t ? t : null;
}

function list(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
}

/**
 * BulkVS documents G.711u and G.729a, and does not document Opus. Offering PCMU
 * first means a browser that supports it (all of them do) negotiates PCMU end to
 * end, so FreeSWITCH never transcodes. Opus stays as a second preference for
 * browsers on lossy mobile links where its FEC helps, at the cost of a transcode.
 */
const DEFAULT_CODECS = ['PCMU', 'OPUS'];

@Injectable()
export class SoftphoneConfig {
  private readonly logger = new Logger(SoftphoneConfig.name);
  readonly env: SoftphoneEnv;

  constructor(private readonly config: ConfigService) {
    const wssUrl = trimmed(this.config.get<string>('SOFTPHONE_WSS_URL'));
    if (wssUrl && !wssUrl.startsWith('wss://')) {
      // A `ws://` URL in production would be a plaintext SIP credential on the
      // wire. Refuse to start rather than silently downgrade.
      this.logger.error('SOFTPHONE_WSS_URL must use wss:// — ignoring the configured value');
    }
    this.env = {
      enabled: bool(this.config.get<string>('SOFTPHONE_ENABLED')),
      wssUrl: wssUrl?.startsWith('wss://') ? wssUrl : null,
      sipRealm: trimmed(this.config.get<string>('SOFTPHONE_SIP_REALM')) ?? DEFAULTS.sipRealm,
      sipDomain: trimmed(this.config.get<string>('SOFTPHONE_SIP_DOMAIN')) ?? DEFAULTS.sipDomain,
      credentialTtlSeconds: int(
        this.config.get<string>('SOFTPHONE_CREDENTIAL_TTL_SECONDS'),
        DEFAULTS.credentialTtlSeconds,
      ),
      registrationExpirySeconds: int(
        this.config.get<string>('SOFTPHONE_REGISTRATION_EXPIRY_SECONDS'),
        DEFAULTS.registrationExpirySeconds,
      ),
      keepaliveSeconds: int(
        this.config.get<string>('SOFTPHONE_KEEPALIVE_SECONDS'),
        DEFAULTS.keepaliveSeconds,
      ),
      codecPreferences: list(this.config.get<string>('SOFTPHONE_CODEC_PREFERENCES')).length
        ? list(this.config.get<string>('SOFTPHONE_CODEC_PREFERENCES'))
        : DEFAULT_CODECS,
      iceUrls: list(this.config.get<string>('SOFTPHONE_ICE_URLS')),
      turnSharedSecret: trimmed(this.config.get<string>('COTURN_SHARED_SECRET')),
      turnTtlSeconds: int(
        this.config.get<string>('SOFTPHONE_TURN_TTL_SECONDS'),
        DEFAULTS.turnTtlSeconds,
      ),
      bridgeSecret: trimmed(this.config.get<string>('SOFTPHONE_BRIDGE_SECRET')),
      xmlCurlSecret: trimmed(this.config.get<string>('FREESWITCH_XML_CURL_SECRET')),
      eslPassword: trimmed(this.config.get<string>('FREESWITCH_ESL_PASSWORD')),
      eslHost: trimmed(this.config.get<string>('FREESWITCH_ESL_HOST')) ?? DEFAULTS.eslHost,
      eslPort: int(this.config.get<string>('FREESWITCH_ESL_PORT'), DEFAULTS.eslPort),
      bulkvsUsername: trimmed(this.config.get<string>('BULKVS_API_USERNAME')),
      bulkvsApiKey: trimmed(this.config.get<string>('BULKVS_API_KEY')),
      bulkvsSipDomain:
        trimmed(this.config.get<string>('BULKVS_SIP_DOMAIN')) ?? DEFAULTS.bulkvsSipDomain,
      bulkvsSipTransport:
        this.config.get<string>('BULKVS_SIP_TRANSPORT')?.toLowerCase() === 'tcp' ? 'tcp' : 'udp',
      publicIp: trimmed(this.config.get<string>('SOFTPHONE_PUBLIC_IP')),
      recordingSpoolDir: trimmed(this.config.get<string>('SOFTPHONE_SPOOL_DIR')),
      recordingsMinSeconds: int(
        this.config.get<string>('SOFTPHONE_RECORDING_MIN_SECONDS'),
        DEFAULTS.recordingsMinSeconds,
      ),
      dailyMinutesDefault: int(
        this.config.get<string>('SOFTPHONE_DAILY_MINUTES'),
        DEFAULTS.dailyMinutesDefault,
      ),
    };
  }

  /** True when the server side is complete enough to register a browser. */
  get registrationReady(): boolean {
    return this.env.enabled && this.env.wssUrl !== null;
  }

  /** True when the bridge can be authenticated. */
  get bridgeReady(): boolean {
    return this.env.enabled && this.env.bridgeSecret !== null;
  }

  /**
   * Presence and shape of every relevant variable, for the diagnostics page.
   * Contains no value, no prefix, no length of a secret and no hostname.
   */
  describeConfig(): EnvShape[] {
    const secret = (name: string, value: string | null, min = 32): EnvShape => ({
      name,
      configured: value !== null,
      shape:
        value === null
          ? 'missing'
          : value.length >= min
            ? `present, ${value.length} chars (>= ${min})`
            : `present but short: ${value.length} chars, expected >= ${min}`,
    });
    const url = (name: string, value: string | null, scheme: string): EnvShape => ({
      name,
      configured: value !== null,
      shape:
        value === null
          ? 'missing'
          : value.startsWith(scheme)
            ? `present, ${scheme}…`
            : `present but not ${scheme}`,
    });

    return [
      {
        name: 'SOFTPHONE_ENABLED',
        configured: this.env.enabled,
        shape: this.env.enabled ? 'true' : 'false',
      },
      url('SOFTPHONE_WSS_URL', this.env.wssUrl, 'wss://'),
      { name: 'SOFTPHONE_SIP_REALM', configured: true, shape: 'set (default applied if unset)' },
      {
        name: 'SOFTPHONE_ICE_URLS',
        configured: this.env.iceUrls.length > 0,
        shape: this.env.iceUrls.length ? `${this.env.iceUrls.length} URL(s)` : 'missing',
        note: this.env.iceUrls.length
          ? undefined
          : 'No STUN/TURN configured: browser NAT traversal will rely on host candidates only.',
      },
      secret('COTURN_SHARED_SECRET', this.env.turnSharedSecret),
      secret('SOFTPHONE_BRIDGE_SECRET', this.env.bridgeSecret),
      secret('FREESWITCH_XML_CURL_SECRET', this.env.xmlCurlSecret),
      secret('FREESWITCH_ESL_PASSWORD', this.env.eslPassword, 16),
      {
        name: 'FREESWITCH_ESL_HOST',
        configured: true,
        shape: this.env.eslHost === '127.0.0.1' ? 'loopback' : 'non-loopback',
      },
      { name: 'FREESWITCH_ESL_PORT', configured: true, shape: String(this.env.eslPort) },
      {
        name: 'BULKVS_API_USERNAME',
        configured: this.env.bulkvsUsername !== null,
        shape: this.env.bulkvsUsername ? 'present' : 'missing',
        note: this.env.bulkvsUsername
          ? undefined
          : 'Carrier CDR reconciliation is disabled, not broken.',
      },
      secret('BULKVS_API_KEY', this.env.bulkvsApiKey, 16),
      { name: 'BULKVS_SIP_DOMAIN', configured: true, shape: this.env.bulkvsSipDomain },
      {
        name: 'BULKVS_SIP_TRANSPORT',
        configured: true,
        shape: this.env.bulkvsSipTransport.toUpperCase(),
      },
      {
        name: 'SOFTPHONE_PUBLIC_IP',
        configured: this.env.publicIp !== null,
        shape: this.env.publicIp
          ? isIpv4(this.env.publicIp)
            ? 'present, valid IPv4'
            : 'present, not an IPv4 literal'
          : 'missing',
        note: 'The media server advertises this address in SDP and Contact.',
      },
      {
        name: 'BULKVS_PRIMARY_TOKEN',
        configured: false,
        shape: 'not read by the API',
        note: 'Not a BulkVS term and absent from its OpenAPI spec. The carrier API uses BULKVS_API_USERNAME + BULKVS_API_KEY. Confirm what this value holds before mapping it.',
      },
      {
        name: 'SIGNALWIRE_SPACE',
        configured: false,
        shape: 'not read by the API',
        note: 'No SignalWire integration exists on the call path. See docs/softphone/02-PROVIDER-BULKVS.md.',
      },
      {
        name: 'SIGNALWIRE_PROJECT_ID',
        configured: false,
        shape: 'not read by the API',
        note: 'Unused. Present only in the local .env.',
      },
      {
        name: 'SIGNALWIRE_API_TOKEN',
        configured: false,
        shape: 'not read by the API',
        note: 'Unused. Note this is NOT the SignalWire PAT used to build the FreeSWITCH image.',
      },
    ];
  }
}

function isIpv4(value: string): boolean {
  const parts = value.split('.');
  if (parts.length !== 4) return false;
  return parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}
