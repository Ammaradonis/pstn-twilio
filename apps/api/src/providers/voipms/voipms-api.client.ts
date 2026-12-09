import { Injectable, Logger } from '@nestjs/common';

import { PstnConfig } from '../pstn.config';

/**
 * A thin, defensive client for the VoIP.ms REST API (`GET /api/v1/rest.php`).
 *
 * Three things about this provider shape the design:
 *
 * 1. **HTTP 200 does not mean success.** Every response is a JSON envelope with a
 *    `status` field; `invalid_credentials`, `ip_not_enabled` and `no_sms` all arrive
 *    with HTTP 200. So the status is inspected on every call and a non-`success`
 *    status becomes a typed error — never an empty result, which would look like
 *    "the account has no numbers".
 * 2. **The API is GET-only with query parameters.** Credentials therefore appear in
 *    a URL. They are never logged, the URL is never logged, and errors carry the
 *    provider's status string only.
 * 3. **The account must allow-list the caller's IP.** `getIP` is the one method that
 *    works without an allow-list, which is exactly what makes it useful: the
 *    diagnostics page calls it and reports the address the operator has to add, so
 *    the blocker is a one-line fix instead of a mystery.
 *
 * Response rows are mapped defensively: the provider's own field names are tried in
 * a documented order, and the untouched row is kept in metadata. If VoIP.ms renames
 * a field, a sync degrades to "fewer capabilities known" instead of "wrong data".
 */

export type VoipmsStatus =
  | 'success'
  | 'invalid_credentials'
  | 'ip_not_enabled'
  | 'missing_credentials'
  | 'invalid_method'
  | 'no_sms'
  | 'no_did'
  | 'api_not_enabled'
  | string;

export class VoipmsApiError extends Error {
  constructor(
    message: string,
    readonly status: VoipmsStatus,
    readonly method: string,
  ) {
    super(message);
    this.name = 'VoipmsApiError';
  }
}

export interface VoipmsBalance {
  balance: string | null;
  currency: string | null;
}

export interface VoipmsSipAccount {
  username: string | null;
  protocol: string | null;
  deviceType: string | null;
  callerId: string | null;
  lockInternational: string | null;
  authType: string | null;
  enabled: boolean;
}

export interface VoipmsDid {
  did: string;
  didId: string | null;
  routing: string | null;
  pop: string | null;
  smsAvailable: boolean;
  smsEnabled: boolean;
  mmsAvailable: boolean;
  state: string | null;
  billingType: string | null;
  country: string | null;
  description: string | null;
  raw: Record<string, unknown>;
}

export interface VoipmsMessage {
  id: string;
  from: string;
  to: string;
  message: string;
  timestamp: string | null;
  raw: Record<string, unknown>;
}

type Query = Record<string, string | number | boolean | undefined>;

@Injectable()
export class VoipmsApiClient {
  private readonly logger = new Logger(VoipmsApiClient.name);

  constructor(private readonly config: PstnConfig) {}

  get configured(): boolean {
    return this.config.voipmsApiUsername !== null && this.config.voipmsApiPassword !== null;
  }

  /** The egress address that must be allow-listed. The only method that works before the allow-list is set. */
  async getEgressIp(): Promise<string | null> {
    try {
      const payload = await this.call('getIP', {});
      const ip = firstString(payload, ['ip', 'IP']);
      return ip;
    } catch {
      return null;
    }
  }

  async getBalance(): Promise<VoipmsBalance> {
    if (!this.configured) {
      throw new VoipmsApiError(
        'VoIP.ms API credentials are not configured.',
        'missing_credentials',
        'getBalance',
      );
    }
    const payload = await this.call('getBalance', {});
    return {
      balance: firstString(payload, ['balance', 'current_balance']),
      currency: firstString(payload, ['currency', 'currency_code']) ?? 'USD',
    };
  }

  /**
   * Every DID on the account, with its capabilities and current routing.
   *
   * `getDIDsInfo` is documented to accept no required parameters; `didfilter` is
   * passed empty so the provider returns the whole account rather than a filtered
   * subset that would look like missing numbers.
   */
  async getDidsInfo(): Promise<VoipmsDid[]> {
    if (!this.configured) {
      throw new VoipmsApiError(
        'VoIP.ms API credentials are not configured.',
        'missing_credentials',
        'getDIDsInfo',
      );
    }
    const payload = await this.call('getDIDsInfo', { didfilter: '' }, ['no_did']);
    const rows = asArray(payload.dids);
    return rows.map((row) => mapDid(row)).filter((row): row is VoipmsDid => row !== null);
  }

  /** SIP subaccounts, used to confirm that a FreeSWITCH-facing account exists. */
  async getSubAccounts(): Promise<VoipmsSipAccount[]> {
    if (!this.configured) {
      throw new VoipmsApiError(
        'VoIP.ms API credentials are not configured.',
        'missing_credentials',
        'getSubAccounts',
      );
    }
    const payload = await this.call('getSubAccounts', {});
    return asArray(payload.sub_accounts).map((row) => ({
      username: firstString(row, ['username', 'account']),
      protocol: firstString(row, ['protocol']),
      deviceType: firstString(row, ['device_type']),
      callerId: firstString(row, ['callerid', 'caller_id']),
      lockInternational: firstString(row, ['lock_international']),
      authType: firstString(row, ['auth_type', 'nat']),
      enabled: (firstString(row, ['enabled']) ?? '1') !== '0',
    }));
  }

  /**
   * Sends one message. Returns the provider's message id when it supplies one; a
   * `success` without an id is still a success, and the caller then has nothing to
   * correlate a delivery callback with — which is reported rather than invented.
   */
  async sendSms(input: { did: string; destination: string; message: string }): Promise<{
    providerMessageId: string | null;
    status: string;
    raw: Record<string, unknown>;
  }> {
    if (!this.configured) {
      throw new VoipmsApiError(
        'VoIP.ms API credentials are not configured.',
        'missing_credentials',
        'sendSMS',
      );
    }
    const payload = await this.call('sendSMS', {
      // VoIP.ms expects digits without the leading `+` for both ends. Normalising
      // here means a caller cannot send a number the provider will reject.
      did: digitsOnly(input.did),
      dst: digitsOnly(input.destination),
      message: input.message,
      type: 'json',
    });
    return {
      providerMessageId: firstString(payload, ['sms_id', 'id', 'message_id']),
      status: firstString(payload, ['status']) ?? 'success',
      raw: payload,
    };
  }

  /** Outbound/inbound SMS history for one DID, newest first. */
  async getSms(input: { did?: string; limit?: number } = {}): Promise<VoipmsMessage[]> {
    if (!this.configured) {
      throw new VoipmsApiError(
        'VoIP.ms API credentials are not configured.',
        'missing_credentials',
        'getSMS',
      );
    }
    const payload = await this.call(
      'getSMS',
      {
        did: input.did,
        limit: input.limit ?? 50,
        type: 'json',
      },
      ['no_sms'],
    );
    return asArray(payload.sms).map((row) => ({
      id: firstString(row, ['id', 'sms_id', 'message_id']) ?? '',
      from: firstString(row, ['from', 'src']) ?? '',
      to: firstString(row, ['to', 'dst']) ?? '',
      message: firstString(row, ['message', 'body']) ?? '',
      timestamp: firstString(row, ['date', 'timestamp']),
      raw: row,
    }));
  }

  /**
   * One GET against the API with the account credentials in the query string.
   *
   * `emptyIsSuccess` lists the provider's "nothing to return" statuses. Without it
   * an account with no SMS would look like a failure; with it, an empty answer is
   * an empty answer.
   */
  private async call(
    method: string,
    params: Query,
    emptyIsSuccess: string[] = [],
  ): Promise<Record<string, unknown>> {
    const username = this.config.voipmsApiUsername;
    const password = this.config.voipmsApiPassword;
    if (!username || !password) {
      throw new VoipmsApiError(
        'VoIP.ms API credentials are not configured.',
        'missing_credentials',
        method,
      );
    }

    const search = new URLSearchParams({
      api_username: username,
      api_password: password,
      method,
    });
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined) continue;
      search.set(key, String(value));
    }

    const url = `${this.config.voipmsBaseUrl}?${search.toString()}`;
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(20_000),
      });
    } catch (error) {
      // Never the URL: it contains the credentials.
      this.logger.warn(`VoIP.ms ${method} could not be reached: ${String(error).slice(0, 200)}`);
      throw new VoipmsApiError(`VoIP.ms could not be reached for ${method}.`, 'network', method);
    }

    if (!response.ok) {
      throw new VoipmsApiError(
        `VoIP.ms answered HTTP ${response.status} for ${method}.`,
        `http_${response.status}`,
        method,
      );
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new VoipmsApiError(
        `VoIP.ms returned a non-JSON body for ${method}.`,
        'bad_json',
        method,
      );
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new VoipmsApiError(
        `VoIP.ms returned an unexpected body for ${method}.`,
        'bad_body',
        method,
      );
    }

    const body = payload as Record<string, unknown>;
    const status = firstString(body, ['status']) ?? 'unknown';
    if (status !== 'success' && !emptyIsSuccess.includes(status)) {
      // The status string is logged; the body never is (some errors echo parameters).
      this.logger.warn(`VoIP.ms ${method} refused with status ${status}`);
      throw new VoipmsApiError(describeStatus(status), status, method);
    }
    return body;
  }
}

/** Human sentences for the statuses an operator will actually hit. */
export function describeStatus(status: string): string {
  switch (status) {
    case 'invalid_credentials':
      return 'VoIP.ms rejected the API username or password. The username is the account email and the password is the API password, not the portal password.';
    case 'missing_credentials':
      return 'VoIP.ms API credentials are not configured on this server.';
    case 'ip_not_enabled':
      return "This server's IP address is not allow-listed in the VoIP.ms portal (Main Menu → SOAP and REST/JSON API).";
    case 'ip_not_allowed':
      return "This server's IP address is not allow-listed in the VoIP.ms portal (Main Menu → SOAP and REST/JSON API).";
    case 'api_not_enabled':
      return 'API access is not enabled for this VoIP.ms account.';
    case 'invalid_method':
      return 'VoIP.ms did not recognise the API method.';
    case 'no_did':
      return 'The VoIP.ms account has no DIDs.';
    case 'no_sms':
      return 'No SMS messages were returned for that number.';
    default:
      return `VoIP.ms returned the status "${status}".`;
  }
}

function mapDid(row: Record<string, unknown>): VoipmsDid | null {
  const raw = firstString(row, ['did', 'number', 'phone_number']);
  if (!raw) return null;
  const e164 = raw.startsWith('+') ? raw : `+${raw.replace(/[^\d]/g, '')}`;
  const smsAvailable = truthy(firstString(row, ['sms_available']));
  const smsEnabled = truthy(firstString(row, ['sms_enabled']));
  return {
    did: e164,
    didId: firstString(row, ['did_id', 'id']),
    routing: firstString(row, ['routing', 'route']),
    pop: firstString(row, ['pop', 'server']),
    smsAvailable,
    smsEnabled,
    mmsAvailable: truthy(firstString(row, ['mms_available'])),
    state: firstString(row, ['state', 'status']),
    billingType: firstString(row, ['billing_type']),
    country: firstString(row, ['country']),
    description: firstString(row, ['description', 'friendly_name']),
    raw: row,
  };
}

function firstString(row: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const value = row[key];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return null;
}

function asArray(value: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(value)) {
    return value.filter(
      (entry): entry is Record<string, unknown> =>
        typeof entry === 'object' && entry !== null && !Array.isArray(entry),
    );
  }
  if (value && typeof value === 'object') return [value as Record<string, unknown>];
  return [];
}

function truthy(value: string | null): boolean {
  if (!value) return false;
  return value === '1' || value.toLowerCase() === 'true' || value.toLowerCase() === 'yes';
}

/** Digits only: the form VoIP.ms documents for `did` and `dst`. */
function digitsOnly(value: string): string {
  return value.replace(/[^\d]/g, '');
}
