import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { SignalwireConfigShapeDto } from '@pstn-twilio/shared';

/**
 * Configuration of the SignalWire platform.
 *
 * Isolation rules this file enforces by construction:
 *   - It reads only `SIGNALWIRE_*` names plus three shared-infrastructure names
 *     (`JWT_SECRET`, `DATABASE_URL` via Prisma, `REDIS_URL` via Redis), and never a
 *     `TWILIO_*`, `BULKVS_*`, `SOFTPHONE_*`, `FREESWITCH_*` or `COTURN_*` value.
 *     `signalwire-preservation.test.ts` fails the build if that changes.
 *   - `SIGNALWIRE_SPACE` / `SIGNALWIRE_PROJECT_ID` / `SIGNALWIRE_API_TOKEN` are REST
 *     credentials. They are used only by the read-only REST client, server-side, and are
 *     never a SIP credential: SignalWire's SIP credential is a separate resource whose
 *     username/password live only in the SignalWire FreeSWITCH gateway file on the host.
 *   - Everything is inert unless `SIGNALWIRE_PLATFORM_ENABLED=true`.
 */

export interface SignalwireEnv {
  enabled: boolean;
  /** REST (server-side only). */
  spaceHost: string | null;
  projectId: string | null;
  apiToken: string | null;
  /** The carrier SIP domain from the space's SIP profile (informational here). */
  carrierSipDomain: string | null;
  /** Browser-facing WSS endpoint of the SignalWire FreeSWITCH. */
  wssUrl: string | null;
  /** FreeSWITCH domain / digest realm browsers register into. */
  sipDomain: string | null;
  /** HTTP Basic secret shared with the switch (xml_curl, json_cdr, host agent). */
  fsSecret: string | null;
  fsAllowedIps: string[];
  turnSecret: string | null;
  turnUrls: string[];
  stunUrls: string[];
  turnTtlSeconds: number;
  credentialTtlHours: number;
  registerExpiresSeconds: number;
  sessionTimerSeconds: number;
  maxCallSeconds: number;
  maxConcurrentCallsPerUser: number;
  maxConcurrentCallsAccount: number;
  dailyCallLimit: number;
  intentTtlSeconds: number;
  deviceLimit: number;
  repeatedFailureThreshold: number;
  repeatedFailureWindowMinutes: number;
  honorSharedDnc: boolean;
  echoExtension: string;
  jwtSecret: string | null;
  corsOrigins: string[];
}

export const SIGNALWIRE_FS_BASIC_USER = 'signalwire-fs';
export const SIGNALWIRE_ECHO_EXTENSION = '9196';

function int(value: string | undefined, fallback: number, min: number, max: number): number {
  const parsed = Number.parseInt(value ?? '', 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function list(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function nonEmpty(value: string | undefined): string | null {
  const trimmed = (value ?? '').trim().replace(/^["']|["']$/g, '');
  return trimmed ? trimmed : null;
}

function spaceHost(value: string | undefined): string | null {
  const space = nonEmpty(value);
  if (!space) return null;
  const bare = space.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (!/^[a-z0-9-]+(\.signalwire\.com)?$/i.test(bare)) return null;
  return bare.endsWith('.signalwire.com') ? bare : `${bare}.signalwire.com`;
}

function wss(value: string | undefined): string | null {
  const url = nonEmpty(value);
  if (!url) return null;
  // A browser SIP credential must never travel over a plaintext WebSocket.
  return /^wss:\/\/[a-z0-9.-]+(:\d+)?(\/.*)?$/i.test(url) ? url : null;
}

function hostname(value: string | undefined): string | null {
  const host = nonEmpty(value);
  return host && /^[a-z0-9.-]+$/i.test(host) ? host.toLowerCase() : null;
}

function secret(value: string | undefined, minLength: number): string | null {
  const raw = nonEmpty(value);
  return raw && raw.length >= minLength ? raw : null;
}

export function readSignalwireEnv(get: (name: string) => string | undefined): SignalwireEnv {
  return {
    enabled: get('SIGNALWIRE_PLATFORM_ENABLED') === 'true',
    spaceHost: spaceHost(get('SIGNALWIRE_SPACE')),
    projectId: nonEmpty(get('SIGNALWIRE_PROJECT_ID')),
    apiToken: nonEmpty(get('SIGNALWIRE_API_TOKEN')),
    carrierSipDomain: hostname(get('SIGNALWIRE_CARRIER_SIP_DOMAIN')),
    wssUrl: wss(get('SIGNALWIRE_WSS_URL')),
    sipDomain: hostname(get('SIGNALWIRE_SIP_DOMAIN')),
    fsSecret: secret(get('SIGNALWIRE_FS_SHARED_SECRET'), 32),
    fsAllowedIps: list(get('SIGNALWIRE_FS_ALLOWED_IPS')),
    turnSecret: secret(get('SIGNALWIRE_TURN_SECRET'), 32),
    turnUrls: list(get('SIGNALWIRE_TURN_URLS')).filter((u) => /^turns?:/i.test(u)),
    stunUrls: list(get('SIGNALWIRE_STUN_URLS')).filter((u) => /^stun:/i.test(u)),
    turnTtlSeconds: int(get('SIGNALWIRE_TURN_TTL_SECONDS'), 3600, 300, 86_400),
    credentialTtlHours: int(get('SIGNALWIRE_CREDENTIAL_TTL_HOURS'), 12, 1, 72),
    registerExpiresSeconds: 300,
    // FreeSWITCH answers Session-Expires < 120 with 422, and JsSIP does not retry.
    sessionTimerSeconds: 120,
    maxCallSeconds: int(get('SIGNALWIRE_MAX_CALL_SECONDS'), 3600, 60, 14_400),
    maxConcurrentCallsPerUser: int(get('SIGNALWIRE_MAX_CONCURRENT_CALLS_PER_USER'), 1, 1, 5),
    maxConcurrentCallsAccount: int(get('SIGNALWIRE_MAX_CONCURRENT_CALLS'), 2, 1, 20),
    dailyCallLimit: int(get('SIGNALWIRE_DAILY_CALL_LIMIT'), 50, 1, 1000),
    intentTtlSeconds: int(get('SIGNALWIRE_INTENT_TTL_SECONDS'), 300, 30, 300),
    deviceLimit: int(get('SIGNALWIRE_DEVICE_LIMIT'), 5, 1, 20),
    repeatedFailureThreshold: int(get('SIGNALWIRE_REPEATED_FAILURE_THRESHOLD'), 5, 2, 50),
    repeatedFailureWindowMinutes: int(
      get('SIGNALWIRE_REPEATED_FAILURE_WINDOW_MINUTES'),
      10,
      1,
      120,
    ),
    honorSharedDnc: get('SIGNALWIRE_HONOR_SHARED_DNC') !== 'false',
    echoExtension: SIGNALWIRE_ECHO_EXTENSION,
    jwtSecret: nonEmpty(get('JWT_SECRET')),
    corsOrigins: list(get('SIGNALWIRE_CORS_ORIGINS')),
  };
}

@Injectable()
export class SignalwireConfig {
  readonly env: SignalwireEnv;

  constructor(@Inject(ConfigService) config: ConfigService) {
    this.env = readSignalwireEnv((name) => config.get<string>(name));
  }

  /** WSS + realm + switch secret present. Says nothing about reachability. */
  get sipConfigured(): boolean {
    return Boolean(this.env.wssUrl && this.env.sipDomain && this.env.fsSecret);
  }

  get restConfigured(): boolean {
    return Boolean(this.env.spaceHost && this.env.projectId && this.env.apiToken);
  }

  get turnConfigured(): boolean {
    return Boolean(this.env.turnSecret && this.env.turnUrls.length > 0);
  }

  /** Names and shapes only. A value is never returned, not even a prefix of a secret. */
  describe(): SignalwireConfigShapeDto[] {
    const e = this.env;
    const secretShape = (value: string | null) =>
      value ? `set (${value.length} chars)` : 'unset or too short';
    return [
      {
        name: 'SIGNALWIRE_PLATFORM_ENABLED',
        configured: e.enabled,
        shape: e.enabled ? 'true' : 'false (platform inert)',
      },
      {
        name: 'SIGNALWIRE_SPACE',
        configured: Boolean(e.spaceHost),
        shape: e.spaceHost ? '*.signalwire.com host' : 'unset',
      },
      {
        name: 'SIGNALWIRE_PROJECT_ID',
        configured: Boolean(e.projectId),
        shape: e.projectId ? 'uuid' : 'unset',
      },
      {
        name: 'SIGNALWIRE_API_TOKEN',
        configured: Boolean(e.apiToken),
        shape: secretShape(e.apiToken),
      },
      {
        name: 'SIGNALWIRE_CARRIER_SIP_DOMAIN',
        configured: Boolean(e.carrierSipDomain),
        shape: e.carrierSipDomain ?? 'unset',
      },
      {
        name: 'SIGNALWIRE_WSS_URL',
        configured: Boolean(e.wssUrl),
        shape: e.wssUrl ?? 'unset or not wss://',
      },
      {
        name: 'SIGNALWIRE_SIP_DOMAIN',
        configured: Boolean(e.sipDomain),
        shape: e.sipDomain ?? 'unset',
      },
      {
        name: 'SIGNALWIRE_FS_SHARED_SECRET',
        configured: Boolean(e.fsSecret),
        shape: secretShape(e.fsSecret),
      },
      {
        name: 'SIGNALWIRE_FS_ALLOWED_IPS',
        configured: e.fsAllowedIps.length > 0,
        shape: e.fsAllowedIps.length
          ? `${e.fsAllowedIps.length} address(es)`
          : 'unset (Basic auth only)',
      },
      {
        name: 'SIGNALWIRE_TURN_SECRET',
        configured: Boolean(e.turnSecret),
        shape: secretShape(e.turnSecret),
      },
      {
        name: 'SIGNALWIRE_TURN_URLS',
        configured: e.turnUrls.length > 0,
        shape: `${e.turnUrls.length} URL(s)`,
      },
      {
        name: 'SIGNALWIRE_STUN_URLS',
        configured: e.stunUrls.length > 0,
        shape: `${e.stunUrls.length} URL(s)`,
      },
      {
        name: 'JWT_SECRET',
        configured: Boolean(e.jwtSecret),
        shape: e.jwtSecret ? 'set (shared session contract)' : 'unset',
      },
    ];
  }
}
