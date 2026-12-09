import { generateKeyPairSync, sign } from 'node:crypto';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { PstnConfig } from '../pstn.config';

import { TelnyxApiClient, TelnyxApiError, describeTelnyxError } from './telnyx-api.client';

/**
 * The Telnyx client: capability mapping, error mapping, and the webhook signature.
 *
 * The signature tests generate a real Ed25519 key pair, so they prove the check
 * against the actual algorithm Telnyx uses rather than against a mock that could
 * agree with a broken implementation.
 */

function configWith(overrides: Partial<Record<string, unknown>> = {}): PstnConfig {
  return {
    telnyxApiKey: 'KEY-test',
    telnyxBaseUrl: 'https://api.telnyx.com/v2',
    ...overrides,
  } as unknown as PstnConfig;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

describe('TelnyxApiClient.listPhoneNumbers', () => {
  it('maps capabilities from `features` and keeps the connection and messaging profile', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        data: [
          {
            id: 'pn-1',
            phone_number: '+13105550100',
            status: 'active',
            connection_id: '3109936299235083603',
            messaging_profile_id: 'mp-1',
            features: ['voice', 'sms'],
            country: 'US',
            phone_number_type: 'local',
          },
        ],
      }),
    );

    const client = new TelnyxApiClient(configWith());
    const numbers = await client.listPhoneNumbers();

    expect(numbers[0]).toMatchObject({
      id: 'pn-1',
      e164: '+13105550100',
      voice: true,
      sms: true,
      mms: false,
      connectionId: '3109936299235083603',
      messagingProfileId: 'mp-1',
    });
  });

  it('returns an empty list for an account with no numbers', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ data: [], meta: { total_results: 0 } }));
    const client = new TelnyxApiClient(configWith());
    await expect(client.listPhoneNumbers()).resolves.toEqual([]);
  });

  it('maps a 401 to authentication_failed wording without leaking the key', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ errors: [{ code: '10009', detail: 'Authentication failed' }] }, 401),
    );
    const client = new TelnyxApiClient(configWith());
    const error = await client.listPhoneNumbers().catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(TelnyxApiError);
    expect(describeTelnyxError(error)).toMatch(/rejected the API key/);
    expect(describeTelnyxError(error)).not.toContain('KEY-test');
  });
});

describe('TelnyxApiClient.verifyWebhook', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicKeyBase64 = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');

  function signed(body: string, timestamp: number) {
    const signature = sign(null, Buffer.from(`${timestamp}|${body}`, 'utf8'), privateKey);
    return { signature: signature.toString('base64'), timestamp: String(timestamp) };
  }

  it('accepts a correctly signed, current webhook', () => {
    const body = JSON.stringify({ data: { id: 'evt-1', event_type: 'message.received' } });
    const timestamp = Math.floor(Date.now() / 1000);
    const { signature } = signed(body, timestamp);

    const client = new TelnyxApiClient(configWith());
    const result = client.verifyWebhook({
      publicKey: publicKeyBase64,
      signature,
      timestamp: String(timestamp),
      rawBody: Buffer.from(body, 'utf8'),
    });
    expect(result).toEqual({ valid: true, reason: 'ok' });
  });

  it('rejects a body that was changed after signing', () => {
    const body = JSON.stringify({ data: { id: 'evt-1' } });
    const timestamp = Math.floor(Date.now() / 1000);
    const { signature } = signed(body, timestamp);

    const client = new TelnyxApiClient(configWith());
    const result = client.verifyWebhook({
      publicKey: publicKeyBase64,
      signature,
      timestamp: String(timestamp),
      rawBody: Buffer.from(body.replace('evt-1', 'evt-2'), 'utf8'),
    });
    expect(result.valid).toBe(false);
    expect(result.reason).toBe('bad-signature');
  });

  it('rejects a replayed webhook outside the tolerance window', () => {
    const body = JSON.stringify({ data: { id: 'evt-1' } });
    const oldTimestamp = Math.floor(Date.now() / 1000) - 900;
    const { signature } = signed(body, oldTimestamp);

    const client = new TelnyxApiClient(configWith());
    const result = client.verifyWebhook({
      publicKey: publicKeyBase64,
      signature,
      timestamp: String(oldTimestamp),
      rawBody: Buffer.from(body, 'utf8'),
    });
    expect(result.valid).toBe(false);
    expect(result.reason).toBe('expired');
  });

  it('fails closed when no public key is configured', () => {
    const client = new TelnyxApiClient(configWith());
    const result = client.verifyWebhook({
      publicKey: null,
      signature: 'anything',
      timestamp: String(Math.floor(Date.now() / 1000)),
      rawBody: Buffer.from('{}', 'utf8'),
    });
    expect(result).toEqual({ valid: false, reason: 'no-public-key' });
  });

  it('rejects a signature made with a different key', () => {
    const body = '{}';
    const timestamp = Math.floor(Date.now() / 1000);
    const other = generateKeyPairSync('ed25519');
    const signature = sign(null, Buffer.from(`${timestamp}|${body}`, 'utf8'), other.privateKey);

    const client = new TelnyxApiClient(configWith());
    const result = client.verifyWebhook({
      publicKey: publicKeyBase64,
      signature: signature.toString('base64'),
      timestamp: String(timestamp),
      rawBody: Buffer.from(body, 'utf8'),
    });
    expect(result.valid).toBe(false);
  });
});
