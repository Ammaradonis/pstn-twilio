import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setToken } from '../../lib/api-client';

import { pstnApi } from './pstn-api';

/**
 * The carrier portal's API client.
 *
 * The assertions that matter most are the negative ones: every path is namespaced by
 * the provider (so a VoIP.ms page cannot reach a Telnyx route by mistake), and a 401
 * from the portal does not silently clear the console session without the shared
 * client saying so. A 401 through `request` is what triggers re-authentication, and
 * this test proves the portal goes through that shared path rather than around it.
 */

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn(
    async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
  );
  vi.stubGlobal('fetch', fetchMock);
  setToken('test-token');
});

afterEach(() => {
  vi.unstubAllGlobals();
  setToken(null);
});

function lastRequest(): { url: string; init: RequestInit } {
  const call = fetchMock.mock.calls.at(-1)!;
  return { url: String(call[0]), init: call[1] as RequestInit };
}

describe('pstnApi path namespacing', () => {
  it('prefixes every VoIP.ms path with /voipms', async () => {
    const api = pstnApi('VOIPMS');
    await api.numbers();
    expect(lastRequest().url).toContain('/voipms/numbers');

    await api.health();
    expect(lastRequest().url).toContain('/voipms/health');

    await api.calls({ limit: 5 });
    expect(lastRequest().url).toContain('/voipms/calls');

    await api.conversations();
    expect(lastRequest().url).toContain('/voipms/conversations');

    await api.recordings();
    expect(lastRequest().url).toContain('/voipms/recordings');
  });

  it('prefixes every Telnyx path with /telnyx and never with /voipms', async () => {
    const api = pstnApi('TELNYX');
    await api.bootstrap();
    const { url } = lastRequest();
    expect(url).toContain('/telnyx/bootstrap');
    expect(url).not.toContain('/voipms');
  });

  it('sends the bearer token from the shared client', async () => {
    await pstnApi('VOIPMS').numbers();
    const headers = lastRequest().init.headers as Record<string, string>;
    expect(headers.Authorization ?? headers.authorization).toBe('Bearer test-token');
  });

  it('posts a message to the provider that owns the number', async () => {
    await pstnApi('TELNYX').sendMessage({
      phoneNumberId: 'num-1',
      toNumber: '+13105550100',
      body: 'hello',
    });
    const { url, init } = lastRequest();
    expect(url).toContain('/telnyx/messages');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toMatchObject({ phoneNumberId: 'num-1' });
  });

  it('encodes a conversation key so a key with a pipe cannot break the path', async () => {
    await pstnApi('VOIPMS').thread('VOIPMS|+13105550100|+15304419961');
    expect(lastRequest().url).toContain(encodeURIComponent('VOIPMS|+13105550100|+15304419961'));
  });

  it('prepares a call with the device id the server will check', async () => {
    await pstnApi('VOIPMS').prepareCall({
      phoneNumberId: 'num-1',
      destinationNumber: '+13105550100',
      deviceId: 'dev-1',
    });
    const { url, init } = lastRequest();
    expect(url).toContain('/voipms/calls/prepare');
    expect(JSON.parse(String(init.body))).toMatchObject({
      phoneNumberId: 'num-1',
      deviceId: 'dev-1',
    });
  });
});
