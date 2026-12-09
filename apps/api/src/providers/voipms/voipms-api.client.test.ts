import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { PstnConfig } from '../pstn.config';

import { VoipmsApiClient, VoipmsApiError, describeStatus } from './voipms-api.client';

/**
 * The VoIP.ms client, exercised through a stubbed `fetch`.
 *
 * The important cases are the ones where the provider answers HTTP 200 and the
 * operation still failed: `invalid_credentials` and `ip_not_enabled` both arrive
 * that way, and a client that treated 200 as success would report "no numbers"
 * instead of "your IP is not allow-listed".
 */

function configWith(overrides: Partial<Record<string, unknown>> = {}): PstnConfig {
  return {
    voipmsApiUsername: 'owner@example.com',
    voipmsApiPassword: 'secret',
    voipmsBaseUrl: 'https://voip.ms/api/v1/rest.php',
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

describe('VoipmsApiClient.getDidsInfo', () => {
  it('maps DIDs with their capabilities and keeps the raw row', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        status: 'success',
        dids: [
          {
            did: '15304419961',
            did_id: '12345',
            pop: 'atlanta.voip.ms',
            routing: 'account:544413_alkheder',
            sms_available: '1',
            sms_enabled: '1',
            state: 'active',
            billing_type: 'flat',
            country: 'US',
          },
        ],
      }),
    );

    const client = new VoipmsApiClient(configWith());
    const dids = await client.getDidsInfo();

    expect(dids).toHaveLength(1);
    expect(dids[0]).toMatchObject({
      did: '+15304419961',
      didId: '12345',
      pop: 'atlanta.voip.ms',
      routing: 'account:544413_alkheder',
      smsAvailable: true,
      smsEnabled: true,
      state: 'active',
    });
    // The provider's own row is preserved so a renamed field degrades to "unknown",
    // never to invented data.
    expect(dids[0]!.raw).toHaveProperty('billing_type', 'flat');
  });

  it('treats `no_did` as an empty inventory, not as a failure', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ status: 'no_did' }));
    const client = new VoipmsApiClient(configWith());
    await expect(client.getDidsInfo()).resolves.toEqual([]);
  });

  it('surfaces ip_not_enabled as a typed refusal', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ status: 'ip_not_enabled' }));
    const client = new VoipmsApiClient(configWith());
    await expect(client.getDidsInfo()).rejects.toMatchObject({
      status: 'ip_not_enabled',
      method: 'getDIDsInfo',
    });
  });

  it('surfaces invalid_credentials as a typed refusal', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ status: 'invalid_credentials' }));
    const client = new VoipmsApiClient(configWith());
    const error = await client.getDidsInfo().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(VoipmsApiError);
    expect((error as VoipmsApiError).status).toBe('invalid_credentials');
  });

  it('never puts the credentials in the thrown message', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ status: 'invalid_credentials' }));
    const client = new VoipmsApiClient(configWith());
    const error = await client.getDidsInfo().catch((caught: unknown) => caught);
    expect(String((error as Error).message)).not.toContain('secret');
    expect(String((error as Error).message)).not.toContain('owner@example.com');
  });

  it('refuses to call without credentials rather than sending an anonymous request', async () => {
    const client = new VoipmsApiClient(
      configWith({ voipmsApiUsername: null, voipmsApiPassword: null }),
    );
    await expect(client.getDidsInfo()).rejects.toMatchObject({ status: 'missing_credentials' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('VoipmsApiClient.getBalance / getEgressIp', () => {
  it('reads balance and currency', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ status: 'success', balance: '12.34', currency: 'USD' }),
    );
    const client = new VoipmsApiClient(configWith());
    await expect(client.getBalance()).resolves.toEqual({ balance: '12.34', currency: 'USD' });
  });

  it('reads the egress IP for the allow-list hint', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ status: 'success', ip: '203.0.113.9' }));
    const client = new VoipmsApiClient(configWith());
    await expect(client.getEgressIp()).resolves.toBe('203.0.113.9');
  });

  it('returns null rather than throwing when the IP probe fails', async () => {
    fetchMock.mockRejectedValue(new Error('network down'));
    const client = new VoipmsApiClient(configWith());
    await expect(client.getEgressIp()).resolves.toBeNull();
  });
});

describe('VoipmsApiClient.sendSms', () => {
  it('sends the DID and destination without the leading plus, and returns the id', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ status: 'success', sms_id: 'abc123' }));
    const client = new VoipmsApiClient(configWith());

    const result = await client.sendSms({
      did: '+15304419961',
      destination: '+13105550100',
      message: 'hello',
    });

    expect(result.providerMessageId).toBe('abc123');
    const url = String(fetchMock.mock.calls[0]![0]);
    const parsed = new URL(url);
    expect(parsed.searchParams.get('did')).toBe('15304419961');
    expect(parsed.searchParams.get('dst')).toBe('13105550100');
    expect(parsed.searchParams.get('method')).toBe('sendSMS');
  });
});

describe('describeStatus', () => {
  it('explains the two blockers an operator actually hits', () => {
    expect(describeStatus('ip_not_enabled')).toMatch(/allow-listed/);
    expect(describeStatus('invalid_credentials')).toMatch(/account email/);
    expect(describeStatus('something-new')).toContain('something-new');
  });
});
