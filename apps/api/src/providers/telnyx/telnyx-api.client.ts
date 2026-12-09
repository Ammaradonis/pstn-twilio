import { createPublicKey, verify as verifySignature } from 'node:crypto';

import { Injectable, Logger } from '@nestjs/common';

import { PstnConfig } from '../pstn.config';

/**
 * A thin, defensive client for the Telnyx v2 API, plus its webhook signature check.
 *
 * Design notes that are specific to Telnyx:
 *
 * 1. **The API key is not a SIP password.** Telnyx `credential_connection`s carry
 *    their own SIP username and password; the API key authenticates REST calls only.
 *    Conflating them is the classic way to end up with a trunk that never registers,
 *    so the two are read from different variables and reported separately.
 * 2. **Errors are JSON:API documents.** `{errors:[{code,title,detail}]}`. The status
 *    and the first error code are surfaced; the request URL and the key never are.
 * 3. **Webhooks are signed with Ed25519.** `telnyx-signature-ed25519` carries a
 *    base64 signature over `<timestamp>|<raw body>`, and `telnyx-timestamp` bounds
 *    replay. The check is here, next to the API, so a controller cannot accidentally
 *    skip it.
 */

export class TelnyxApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null,
    readonly operation: string,
  ) {
    super(message);
    this.name = 'TelnyxApiError';
  }
}

export interface TelnyxPhoneNumber {
  id: string;
  e164: string;
  status: string | null;
  connectionId: string | null;
  messagingProfileId: string | null;
  voice: boolean;
  sms: boolean;
  mms: boolean;
  country: string | null;
  numberType: string | null;
  raw: Record<string, unknown>;
}

export interface TelnyxConnection {
  id: string;
  name: string;
  recordType: string | null;
  active: boolean;
  outboundVoiceProfileId: string | null;
  webhookEventUrl: string | null;
  raw: Record<string, unknown>;
}

export interface TelnyxOutboundVoiceProfile {
  id: string;
  name: string;
  enabled: boolean;
  servicePlan: string | null;
  whitelistedDestinations: string[];
  concurrentCallLimit: number | null;
  dailySpendLimit: string | null;
  dailySpendLimitEnabled: boolean;
  raw: Record<string, unknown>;
}

@Injectable()
export class TelnyxApiClient {
  private readonly logger = new Logger(TelnyxApiClient.name);

  constructor(private readonly config: PstnConfig) {}

  get configured(): boolean {
    return this.config.telnyxApiKey !== null;
  }

  // ------------------------------------------------------------------ reading

  async listPhoneNumbers(): Promise<TelnyxPhoneNumber[]> {
    const payload = await this.request('GET', '/phone_numbers?page[size]=250');
    return asRows(payload)
      .map(mapPhoneNumber)
      .filter((row): row is TelnyxPhoneNumber => row !== null);
  }

  async listConnections(): Promise<TelnyxConnection[]> {
    const payload = await this.request('GET', '/connections?page[size]=250');
    return asRows(payload).map(mapConnection);
  }

  async getConnection(id: string): Promise<TelnyxConnection | null> {
    try {
      const payload = await this.request('GET', `/connections/${encodeURIComponent(id)}`);
      const data = payload.data;
      if (!data || typeof data !== 'object') return null;
      return mapConnection(data as Record<string, unknown>);
    } catch (error) {
      if (error instanceof TelnyxApiError && error.status === 404) return null;
      throw error;
    }
  }

  async listOutboundVoiceProfiles(): Promise<TelnyxOutboundVoiceProfile[]> {
    const payload = await this.request('GET', '/outbound_voice_profiles?page[size]=250');
    return asRows(payload).map(mapVoiceProfile);
  }

  async listMessagingProfiles(): Promise<Array<{ id: string; name: string; enabled: boolean }>> {
    const payload = await this.request('GET', '/messaging_profiles?page[size]=250');
    return asRows(payload).map((row) => ({
      id: String(row['id'] ?? ''),
      name: String(row['name'] ?? ''),
      enabled: row['enabled'] !== false,
    }));
  }

  async getBalance(): Promise<{ availableCredit: string | null; currency: string | null }> {
    const payload = await this.request('GET', '/balance');
    const data = (payload.data ?? {}) as Record<string, unknown>;
    return {
      availableCredit: str(data['available_credit']) ?? str(data['balance']),
      currency: str(data['currency']),
    };
  }

  // ----------------------------------------------------------------- sending

  async sendMessage(input: {
    from: string;
    to: string;
    text: string;
    messagingProfileId: string;
  }): Promise<{ providerMessageId: string | null; status: string }> {
    const payload = await this.request('POST', '/messages', {
      from: input.from,
      to: input.to,
      text: input.text,
      messaging_profile_id: input.messagingProfileId,
      type: 'SMS',
    });
    const data = (payload.data ?? {}) as Record<string, unknown>;
    // Telnyx reports per-recipient state as `to: [{ status: 'queued' }]`.
    const to = Array.isArray(data['to'])
      ? (data['to'][0] as Record<string, unknown> | undefined)
      : undefined;
    return {
      providerMessageId: str(data['id']),
      status: (to ? str(to['status']) : null) ?? 'queued',
    };
  }

  // -------------------------------------------------------------- webhooks

  /**
   * Verifies a Telnyx webhook.
   *
   * Signed payload is `${telnyx-timestamp}|${rawBody}` with Ed25519. A missing key
   * fails closed: an unverifiable callback is refused rather than trusted, which is
   * the only defensible default for an endpoint that creates messages and changes
   * call state.
   */
  verifyWebhook(input: {
    publicKey: string | null;
    signature: string | null;
    timestamp: string | null;
    rawBody: Buffer;
    toleranceSeconds?: number;
  }): { valid: boolean; reason: string } {
    if (!input.publicKey) return { valid: false, reason: 'no-public-key' };
    if (!input.signature) return { valid: false, reason: 'no-signature' };
    if (!input.timestamp) return { valid: false, reason: 'no-timestamp' };

    const seconds = Number(input.timestamp);
    if (!Number.isFinite(seconds)) return { valid: false, reason: 'bad-timestamp' };
    const tolerance = input.toleranceSeconds ?? 300;
    const skew = Math.abs(Math.floor(Date.now() / 1000) - Math.floor(seconds));
    if (skew > tolerance) return { valid: false, reason: 'expired' };

    try {
      const key = createPublicKey({
        key: Buffer.from(input.publicKey, 'base64'),
        format: 'der',
        type: 'spki',
      });
      const signed = Buffer.concat([Buffer.from(`${input.timestamp}|`, 'utf8'), input.rawBody]);
      const ok = verifySignature(null, signed, key, Buffer.from(input.signature, 'base64'));
      return ok ? { valid: true, reason: 'ok' } : { valid: false, reason: 'bad-signature' };
    } catch {
      return { valid: false, reason: 'unusable-key' };
    }
  }

  // ----------------------------------------------------------------- request

  private async request(
    method: 'GET' | 'POST' | 'PATCH',
    path: string,
    body?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const key = this.config.telnyxApiKey;
    if (!key) {
      throw new TelnyxApiError('TELNYX_API_KEY is not configured.', 0, 'not_configured', path);
    }
    const url = `${this.config.telnyxBaseUrl}${path}`;
    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(20_000),
      });
    } catch (error) {
      this.logger.warn(`Telnyx ${method} ${path} unreachable: ${String(error).slice(0, 200)}`);
      throw new TelnyxApiError('Telnyx could not be reached.', 0, 'network', path);
    }

    const text = await response.text();
    let payload: Record<string, unknown> = {};
    if (text) {
      try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          payload = parsed as Record<string, unknown>;
        }
      } catch {
        if (response.ok) {
          throw new TelnyxApiError(
            'Telnyx returned a non-JSON body.',
            response.status,
            'bad_json',
            path,
          );
        }
      }
    }

    if (!response.ok) {
      const errors = payload['errors'];
      const first =
        Array.isArray(errors) && errors[0] && typeof errors[0] === 'object'
          ? (errors[0] as Record<string, unknown>)
          : null;
      const code = first ? (str(first['code']) ?? null) : null;
      const detail = first ? str(first['detail']) : null;
      this.logger.warn(
        `Telnyx ${method} ${path} refused with ${response.status}${code ? ` (${code})` : ''}`,
      );
      throw new TelnyxApiError(
        detail ?? `Telnyx answered HTTP ${response.status}.`,
        response.status,
        code,
        path,
      );
    }

    return payload;
  }
}

/** Human sentences for the failures an operator will actually hit. */
export function describeTelnyxError(error: unknown): string {
  if (!(error instanceof TelnyxApiError)) return 'Telnyx could not be reached.';
  if (error.status === 401 || error.status === 403) {
    return 'Telnyx rejected the API key, or it lacks the scope for this operation.';
  }
  if (error.status === 0) {
    return error.code === 'not_configured'
      ? 'TELNYX_API_KEY is not configured on this server.'
      : 'Telnyx could not be reached from this server.';
  }
  if (error.status === 404) return 'Telnyx did not find that resource on this account.';
  if (error.status === 422) return error.message || 'Telnyx refused the request as invalid.';
  return error.message || `Telnyx answered HTTP ${error.status}.`;
}

// ---------------------------------------------------------------------------

function asRows(payload: Record<string, unknown>): Array<Record<string, unknown>> {
  const data = payload['data'];
  if (Array.isArray(data)) {
    return data.filter(
      (row): row is Record<string, unknown> =>
        typeof row === 'object' && row !== null && !Array.isArray(row),
    );
  }
  if (data && typeof data === 'object') return [data as Record<string, unknown>];
  return [];
}

function mapPhoneNumber(row: Record<string, unknown>): TelnyxPhoneNumber | null {
  const e164 = str(row['phone_number']);
  const id = str(row['id']);
  if (!e164 || !id) return null;
  const features = Array.isArray(row['features'])
    ? row['features'].filter((entry): entry is string => typeof entry === 'string')
    : [];
  // Capabilities: `features` when present, else the older flat booleans.
  const voice = features.length ? features.includes('voice') : row['voice_enabled'] !== false;
  const sms = features.length
    ? features.includes('sms')
    : Boolean(row['messaging_profile_id']) || row['sms_enabled'] === true;
  const mms = features.length ? features.includes('mms') : row['mms_enabled'] === true;
  return {
    id,
    e164,
    status: str(row['status']),
    connectionId: str(row['connection_id']),
    messagingProfileId: str(row['messaging_profile_id']),
    voice,
    sms,
    mms,
    country: str(row['country']),
    numberType: str(row['phone_number_type']) ?? str(row['number_type']),
    raw: row,
  };
}

function mapConnection(row: Record<string, unknown>): TelnyxConnection {
  return {
    id: String(row['id'] ?? ''),
    name: String(row['connection_name'] ?? row['name'] ?? ''),
    recordType: str(row['record_type']),
    active: row['active'] !== false,
    outboundVoiceProfileId: str(row['outbound_voice_profile_id']),
    webhookEventUrl: str(row['webhook_event_url']),
    raw: row,
  };
}

function mapVoiceProfile(row: Record<string, unknown>): TelnyxOutboundVoiceProfile {
  const destinations = Array.isArray(row['whitelisted_destinations'])
    ? row['whitelisted_destinations'].filter((entry): entry is string => typeof entry === 'string')
    : [];
  return {
    id: String(row['id'] ?? ''),
    name: String(row['name'] ?? ''),
    enabled: row['enabled'] !== false,
    servicePlan: str(row['service_plan']),
    whitelistedDestinations: destinations,
    concurrentCallLimit:
      typeof row['concurrent_call_limit'] === 'number' ? row['concurrent_call_limit'] : null,
    dailySpendLimit: str(row['daily_spend_limit']),
    dailySpendLimitEnabled: row['daily_spend_limit_enabled'] === true,
    raw: row,
  };
}

function str(value: unknown): string | null {
  if (typeof value === 'string' && value.trim() !== '') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}
