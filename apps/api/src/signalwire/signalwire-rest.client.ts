import { Inject, Injectable } from '@nestjs/common';
import type { SignalwireAccountReadinessDto } from '@pstn-twilio/shared';

import { maskSignalwireNumber } from './signalwire-crypto';
import { SignalwireConfig } from './signalwire.config';

/**
 * Read-only client for SignalWire's REST API.
 *
 * READ-ONLY BY CONSTRUCTION: the only network method is `get`, and it refuses any path
 * that is not on `READ_PATHS`. There is no code path in this phase that creates, updates,
 * purchases or deletes a SignalWire resource; doing so needs explicit approval and will
 * be a separate, reviewed change (docs/signalwire/06-APPROVALS.md).
 *
 * The project token is sent only in the Authorization header of a server-side request.
 * Responses are reduced to whitelisted, non-secret fields before they leave this class:
 * the compat Account object, for example, carries an `auth_token` and a `signing_key`.
 */

const READ_PATHS: RegExp[] = [
  /^\/api\/relay\/rest\/sip_profile$/,
  /^\/api\/relay\/rest\/phone_numbers(\?.*)?$/,
  /^\/api\/relay\/rest\/verified_caller_ids(\?.*)?$/,
  /^\/api\/fabric\/resources\/sip_endpoints(\?.*)?$/,
  /^\/api\/project\/tokens$/,
  /^\/api\/laml\/2010-04-01\/Accounts\/[0-9a-f-]{36}$/,
  /^\/api\/laml\/2010-04-01\/Accounts\/[0-9a-f-]{36}\/Calls\/[A-Za-z0-9-]{8,64}\.json$/,
];

export class SignalwireRestError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
  ) {
    super(message);
  }
}

@Injectable()
export class SignalwireRestClient {
  private cache: { at: number; value: SignalwireAccountReadinessDto } | null = null;

  constructor(@Inject(SignalwireConfig) private readonly config: SignalwireConfig) {}

  async get<T>(path: string): Promise<T> {
    const env = this.config.env;
    if (!this.config.restConfigured)
      throw new SignalwireRestError('SignalWire REST credentials are not configured.', null);
    if (!READ_PATHS.some((pattern) => pattern.test(path))) {
      throw new SignalwireRestError('Refused: path is not on the read-only allowlist.', null);
    }
    const auth = Buffer.from(`${env.projectId}:${env.apiToken}`).toString('base64');
    const response = await fetch(`https://${env.spaceHost}${path}`, {
      method: 'GET',
      headers: { Authorization: `Basic ${auth}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok)
      throw new SignalwireRestError(
        `SignalWire answered HTTP ${response.status}.`,
        response.status,
      );
    return (await response.json()) as T;
  }

  /** The account-readiness report. Cached five minutes; every field is non-secret. */
  async readiness(force = false): Promise<SignalwireAccountReadinessDto> {
    if (!force && this.cache && Date.now() - this.cache.at < 300_000) return this.cache.value;
    const base: SignalwireAccountReadinessDto = {
      checkedAt: new Date().toISOString(),
      reachable: false,
      error: null,
      account: null,
      sipDomain: null,
      defaultCodecs: [],
      defaultEncryption: null,
      sipCredentialCount: null,
      phoneNumberCount: null,
      verifiedCallerIds: [],
      tokenPermissions: null,
      balanceReadable: false,
      notes: [
        'Read-only probe. Nothing is created, purchased or changed.',
        'The balance endpoint (/api/space/balance) accepts only a Personal Access Token, so this API cannot read the balance or do a pre-call balance check.',
        'A trial-mode space can register SIP credentials but cannot place outbound calls from them (SignalWire trial-mode docs).',
      ],
    };
    if (!this.config.restConfigured) {
      const value = {
        ...base,
        error: 'SIGNALWIRE_SPACE / SIGNALWIRE_PROJECT_ID / SIGNALWIRE_API_TOKEN are not all set.',
      };
      this.cache = { at: Date.now(), value };
      return value;
    }
    const projectId = this.config.env.projectId as string;
    type List = { data?: unknown[] };
    const settle = async <T>(promise: Promise<T>): Promise<T | null> => promise.catch(() => null);
    const [account, profile, endpoints, numbers, verified, tokens] = await Promise.all([
      settle(
        this.get<{ status?: string; type?: string }>(`/api/laml/2010-04-01/Accounts/${projectId}`),
      ),
      settle(
        this.get<{ domain?: string; default_codecs?: string[]; default_encryption?: string }>(
          '/api/relay/rest/sip_profile',
        ),
      ),
      settle(this.get<List>('/api/fabric/resources/sip_endpoints')),
      settle(this.get<List>('/api/relay/rest/phone_numbers')),
      settle(
        this.get<{ data?: { id?: string; number?: string; verified?: boolean }[] }>(
          '/api/relay/rest/verified_caller_ids',
        ),
      ),
      settle(this.get<{ data?: { permissions?: string[] }[] }>('/api/project/tokens')),
    ]);
    const value: SignalwireAccountReadinessDto = {
      ...base,
      reachable: Boolean(account || profile),
      error: account || profile ? null : 'SignalWire did not answer the read-only probes.',
      account: account ? { status: account.status ?? null, type: account.type ?? null } : null,
      sipDomain: profile?.domain ?? null,
      defaultCodecs: Array.isArray(profile?.default_codecs)
        ? profile.default_codecs.slice(0, 20)
        : [],
      defaultEncryption: profile?.default_encryption ?? null,
      sipCredentialCount: Array.isArray(endpoints?.data) ? endpoints.data.length : null,
      phoneNumberCount: Array.isArray(numbers?.data) ? numbers.data.length : null,
      verifiedCallerIds: (verified?.data ?? []).slice(0, 10).map((entry) => ({
        id: String(entry.id ?? ''),
        maskedNumber: maskSignalwireNumber(entry.number ?? ''),
        verified: entry.verified === true,
      })),
      tokenPermissions: tokens?.data
        ? Array.from(
            new Set(
              tokens.data.flatMap((token) =>
                Array.isArray(token.permissions) ? token.permissions : [],
              ),
            ),
          ).sort()
        : null,
    };
    this.cache = { at: Date.now(), value };
    return value;
  }

  /**
   * Confirms with SignalWire (read-only) that a number may be used as `send_as`: it must
   * be purchased in the space, or a verified caller ID. Returns the kind and resource id.
   */
  async confirmCallerId(
    e164: string,
  ): Promise<{ kind: 'PURCHASED' | 'VERIFIED'; resourceId: string } | null> {
    const numbers = await this.get<{ data?: { id?: string; number?: string }[] }>(
      '/api/relay/rest/phone_numbers',
    );
    const purchased = numbers.data?.find((entry) => entry.number === e164);
    if (purchased?.id) return { kind: 'PURCHASED', resourceId: purchased.id };
    const verified = await this.get<{
      data?: { id?: string; number?: string; verified?: boolean }[];
    }>('/api/relay/rest/verified_caller_ids');
    const match = verified.data?.find((entry) => entry.number === e164 && entry.verified === true);
    if (match?.id) return { kind: 'VERIFIED', resourceId: match.id };
    return null;
  }
}
