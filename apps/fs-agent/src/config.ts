/**
 * The agent's configuration.
 *
 * Read once at startup and validated loudly. A missing requirement stops the process
 * with a message naming the variable — never a silent half-working bridge, because a
 * bridge that runs but cannot authenticate produces the worst possible outcome: calls
 * that connect and are never recorded anywhere.
 */

export interface AgentConfig {
  eslHost: string;
  eslPort: number;
  eslPassword: string;

  apiBaseUrl: string;
  bridgeSecret: string;
  /** Device id reported in logs, so two agents on one host are distinguishable. */
  agentName: string;

  spoolDir: string;
  pollIntervalMs: number;
  statusIntervalMs: number;
  batchSize: number;
  /** Event classes subscribed on the media server. */
  eventSpec: string;
  /** Gateway name in sofia.conf, used for the status report. */
  gatewayName: string;
  /**
   * Every gateway the status report should query. Additive: with only
   * FREESWITCH_GATEWAY_NAME set this is exactly that one name, so the existing
   * BulkVS deployment reports identically. With FREESWITCH_GATEWAY_NAMES (comma
   * separated) each gateway gets its own state in the report, which is what lets
   * the VoIP.ms and Telnyx diagnostics ask about their own trunk instead of
   * inferring it from BulkVS's.
   */
  gatewayNames: string[];
  sipProfile: string;

  r2: {
    accountId: string | null;
    bucket: string | null;
    accessKeyId: string | null;
    secretAccessKey: string | null;
    prefix: string;
  };

  /** When false the agent reports only; it will not execute control commands. */
  allowCommands: boolean;
}

export class ConfigError extends Error {}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new ConfigError(`${name} is required and is not set.`);
  return value;
}

function optionalInt(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new ConfigError(`${name} must be a positive integer.`);
  }
  return Math.floor(value);
}

/**
 * The gateways to report. `FREESWITCH_GATEWAY_NAMES` wins when present; otherwise the
 * single `FREESWITCH_GATEWAY_NAME` is used, which keeps every existing deployment's
 * report byte-identical. Values are validated against a conservative pattern because
 * they are interpolated into an ESL command.
 */
function gatewayNamesFrom(env: NodeJS.ProcessEnv): string[] {
  const multi = env.FREESWITCH_GATEWAY_NAMES?.split(',').map((part) => part.trim());
  const single = env.FREESWITCH_GATEWAY_NAME?.trim();
  const names = (multi && multi.length > 0 ? multi : single ? [single] : ['bulkvs']).filter(
    (name) => /^[A-Za-z0-9_.-]{1,64}$/.test(name),
  );
  return names.length > 0 ? names : ['bulkvs'];
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AgentConfig {
  const apiBaseUrl = required(env, 'SOFTPHONE_API_URL').replace(/\/+$/, '');
  if (!/^https:\/\//.test(apiBaseUrl) && !/^http:\/\/localhost/.test(apiBaseUrl)) {
    // The bridge carries call records and recording bytes. Plaintext to anything but
    // localhost is refused rather than warned about.
    throw new ConfigError(
      'SOFTPHONE_API_URL must use https:// (http:// is allowed only for localhost).',
    );
  }

  const bridgeSecret = required(env, 'SOFTPHONE_BRIDGE_SECRET');
  if (bridgeSecret.length < 32) {
    throw new ConfigError('SOFTPHONE_BRIDGE_SECRET must be at least 32 characters.');
  }

  return {
    eslHost: env.FREESWITCH_ESL_HOST?.trim() || '127.0.0.1',
    eslPort: optionalInt(env, 'FREESWITCH_ESL_PORT', 8021),
    eslPassword: required(env, 'FREESWITCH_ESL_PASSWORD'),

    apiBaseUrl,
    bridgeSecret,
    agentName: env.SOFTPHONE_AGENT_NAME?.trim() || 'fs-agent',

    spoolDir: env.SOFTPHONE_SPOOL_DIR?.trim() || '/var/lib/freeswitch/spool/recordings',
    pollIntervalMs: optionalInt(env, 'SOFTPHONE_AGENT_POLL_MS', 2_000),
    statusIntervalMs: optionalInt(env, 'SOFTPHONE_AGENT_STATUS_MS', 60_000),
    batchSize: optionalInt(env, 'SOFTPHONE_AGENT_BATCH', 100),
    eventSpec:
      env.SOFTPHONE_AGENT_EVENTS?.trim() ||
      'CHANNEL_CREATE CHANNEL_PROGRESS CHANNEL_PROGRESS_MEDIA CHANNEL_ANSWER CHANNEL_BRIDGE CHANNEL_HOLD CHANNEL_UNHOLD CHANNEL_HANGUP_COMPLETE RECORD_STOP',
    gatewayName: env.FREESWITCH_GATEWAY_NAME?.trim() || 'bulkvs',
    gatewayNames: gatewayNamesFrom(env),
    sipProfile: env.FREESWITCH_SIP_PROFILE?.trim() || 'internal',

    r2: {
      accountId: env.R2_ACCOUNT_ID?.trim() || env.CLOUDFLARE_ACCOUNT_ID?.trim() || null,
      bucket: env.R2_RECORDINGS_BUCKET?.trim() || null,
      accessKeyId: env.R2_ACCESS_KEY_ID?.trim() || null,
      secretAccessKey: env.R2_SECRET_ACCESS_KEY?.trim() || null,
      prefix: env.R2_SOFTPHONE_PREFIX?.trim() || 'softphone/recordings',
    },

    allowCommands: (env.SOFTPHONE_AGENT_ALLOW_COMMANDS ?? 'true').toLowerCase() !== 'false',
  };
}

/** True when the recording uploader has everything it needs. */
export function r2Configured(config: AgentConfig): boolean {
  return Boolean(
    config.r2.accountId && config.r2.bucket && config.r2.accessKeyId && config.r2.secretAccessKey,
  );
}
