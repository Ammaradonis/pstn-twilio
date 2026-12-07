import { createHash, createHmac } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

import { SignedApiClient } from './api-client';
import { ConfigError, loadConfig, r2Configured } from './config';
import { deriveKey, sha256Hex, signV4 } from './recordings';

describe('agent configuration', () => {
  const base = {
    SOFTPHONE_API_URL: 'https://api.example.test',
    SOFTPHONE_BRIDGE_SECRET: 'a'.repeat(40),
    FREESWITCH_ESL_PASSWORD: 'esl-password-123456',
  };

  it('accepts a complete configuration', () => {
    const config = loadConfig(base as NodeJS.ProcessEnv);
    expect(config.apiBaseUrl).toBe('https://api.example.test');
    expect(config.eslHost).toBe('127.0.0.1');
    expect(config.eslPort).toBe(8021);
    expect(config.spoolDir).toContain('spool');
  });

  it('strips a trailing slash from the API URL', () => {
    const config = loadConfig({
      ...base,
      SOFTPHONE_API_URL: 'https://api.example.test///',
    } as NodeJS.ProcessEnv);
    expect(config.apiBaseUrl).toBe('https://api.example.test');
  });

  it.each(['SOFTPHONE_API_URL', 'SOFTPHONE_BRIDGE_SECRET', 'FREESWITCH_ESL_PASSWORD'])(
    'refuses to start without %s',
    (name) => {
      const env = { ...base } as Record<string, string>;
      delete env[name];
      expect(() => loadConfig(env as NodeJS.ProcessEnv)).toThrow(ConfigError);
    },
  );

  it('refuses a plaintext API URL that is not localhost', () => {
    expect(() =>
      loadConfig({
        ...base,
        SOFTPHONE_API_URL: 'http://api.example.test',
      } as NodeJS.ProcessEnv),
    ).toThrow(/https/);
  });

  it('allows http only for localhost development', () => {
    expect(() =>
      loadConfig({ ...base, SOFTPHONE_API_URL: 'http://localhost:3000' } as NodeJS.ProcessEnv),
    ).not.toThrow();
  });

  it('refuses a short bridge secret', () => {
    expect(() =>
      loadConfig({ ...base, SOFTPHONE_BRIDGE_SECRET: 'short' } as NodeJS.ProcessEnv),
    ).toThrow(/32 characters/);
  });

  it('reports whether R2 is fully configured', () => {
    expect(r2Configured(loadConfig(base as NodeJS.ProcessEnv))).toBe(false);
    const full = loadConfig({
      ...base,
      R2_ACCOUNT_ID: 'acct',
      R2_RECORDINGS_BUCKET: 'bucket',
      R2_ACCESS_KEY_ID: 'key',
      R2_SECRET_ACCESS_KEY: 'secret',
    } as NodeJS.ProcessEnv);
    expect(r2Configured(full)).toBe(true);
  });
});

describe('signed API client', () => {
  const NOW = 1_767_225_600_000;

  it('signs the timestamp, nonce and body hash', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;

    const client = new SignedApiClient({
      baseUrl: 'https://api.example.test',
      secret: 'shared-secret',
      fetchImpl,
      now: () => NOW,
    });

    const body = { events: [{ dedupeKey: 'a' }] };
    const result = await client.post('/api/softphone/bridge/events', body);
    expect(result.ok).toBe(true);

    const headers = calls[0]!.init.headers as Record<string, string>;
    const payload = JSON.stringify(body);
    const bodyHash = createHash('sha256').update(payload).digest('hex');

    expect(headers['X-Softphone-Timestamp']).toBe(String(Math.floor(NOW / 1000)));
    expect(headers['X-Softphone-Body-Sha256']).toBe(bodyHash);
    expect(headers['X-Softphone-Nonce']).toMatch(/^[0-9a-f]{32}$/);

    const expected = createHmac('sha256', 'shared-secret')
      .update(`${Math.floor(NOW / 1000)}.${headers['X-Softphone-Nonce']}.${bodyHash}`)
      .digest('hex');
    expect(headers['X-Softphone-Signature']).toBe(expected);
  });

  it('uses a fresh nonce per request, so two identical posts differ', async () => {
    const nonces: string[] = [];
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      nonces.push((init.headers as Record<string, string>)['X-Softphone-Nonce']!);
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;
    const client = new SignedApiClient({
      baseUrl: 'https://x.test',
      secret: 's',
      fetchImpl,
      now: () => NOW,
    });
    await client.post('/a', { same: true });
    await client.post('/a', { same: true });
    expect(nonces[0]).not.toBe(nonces[1]);
  });

  it('reports a non-2xx without throwing', async () => {
    const fetchImpl = vi.fn(
      async () => new Response('nope', { status: 401 }),
    ) as unknown as typeof fetch;
    const client = new SignedApiClient({ baseUrl: 'https://x.test', secret: 's', fetchImpl });
    const result = await client.get('/a');
    expect(result.ok).toBe(false);
    expect(result.status).toBe(401);
  });

  it('reports a network error as a result, not an exception', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;
    const client = new SignedApiClient({ baseUrl: 'https://x.test', secret: 's', fetchImpl });
    const result = await client.get('/a');
    expect(result.ok).toBe(false);
    expect(result.status).toBe(0);
    expect(result.error).toContain('ECONNREFUSED');
  });
});

describe('Signature V4 for R2 uploads', () => {
  const NOW = new Date('2026-01-01T00:00:00.000Z');

  it('derives a deterministic 32-byte signing key', () => {
    const key = deriveKey('wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY', '20260101', 'auto', 's3');
    expect(key).toHaveLength(32);
    const again = deriveKey('wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY', '20260101', 'auto', 's3');
    expect(key.equals(again)).toBe(true);
  });

  it('produces the required headers with a sorted SignedHeaders list', () => {
    const headers = signV4({
      method: 'PUT',
      host: 'acct.r2.cloudflarestorage.com',
      path: '/bucket/key.wav',
      payloadHash: sha256Hex('audio'),
      region: 'auto',
      service: 's3',
      accessKeyId: 'AKID',
      secretAccessKey: 'SECRET',
      now: NOW,
      extraHeaders: { 'content-type': 'audio/wav' },
    });

    expect(headers['x-amz-date']).toBe('20260101T000000Z');
    expect(headers.Authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKID\/20260101\/auto\/s3\/aws4_request/,
    );

    const signedHeaders = /SignedHeaders=([^,]+)/.exec(headers.Authorization!)![1]!;
    expect(signedHeaders).toBe('content-type;host;x-amz-content-sha256;x-amz-date');
    expect(signedHeaders.split(';')).toEqual([...signedHeaders.split(';')].sort());
  });

  it('changes the signature when the payload changes', () => {
    const sign = (payloadHash: string) =>
      signV4({
        method: 'PUT',
        host: 'h',
        path: '/p',
        payloadHash,
        region: 'auto',
        service: 's3',
        accessKeyId: 'AKID',
        secretAccessKey: 'SECRET',
        now: NOW,
      }).Authorization!;
    expect(sign(sha256Hex('a'))).not.toBe(sign(sha256Hex('b')));
  });
});
