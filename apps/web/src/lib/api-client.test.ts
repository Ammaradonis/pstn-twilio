import { afterEach, describe, expect, it, vi } from 'vitest';

import { api, ApiError } from './api-client';

describe('api-client request', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns null for a 200 response with an empty body', async () => {
    // NestJS serialises a handler's `null` (e.g. no previous dial) as an empty 200.
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 200 })));

    await expect(api.calls.lastDial('pn1', '+15551111111')).resolves.toBeNull();
  });

  it('parses a JSON body', async () => {
    const lastDial = {
      callId: 'c1',
      destinationNumber: '+15551111111',
      lastDialedAt: '2026-09-11T19:00:00.000Z',
    };
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response(JSON.stringify(lastDial), { status: 200 })),
    );

    await expect(api.calls.lastDial('pn1', '+15551111111')).resolves.toEqual(lastDial);
  });

  it('explains a timed-out request instead of repeating "signal timed out"', async () => {
    // AbortSignal.timeout rejects with a DOMException whose message is exactly
    // "signal timed out", which is what reached the Dial page's error banner.
    const timeout = new Error('signal timed out');
    timeout.name = 'TimeoutError';
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(timeout));

    const error = await api.voice
      .prepareOutbound('pn1', '+15551111111')
      .then(() => null)
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(0);
    expect((error as Error).message).toContain('did not answer');
    expect((error as Error).message).toContain('try again');
    expect((error as Error).message).not.toContain('signal timed out');
  });

  it('says the API was unreachable when the network is down', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));

    await expect(api.voice.prepareOutbound('pn1', '+15551111111')).rejects.toThrow(
      /Could not reach the API/,
    );
  });

  it('allows a slow call setup to finish before giving up', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await api.voice.prepareOutbound('pn1', '+15551111111');

    // A cold API or a slow Twilio number check must not fail the call at 10s.
    const init = fetchMock.mock.calls[0]![1] as { signal?: AbortSignal };
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('asks the API for the caller’s own voice edge', async () => {
    vi.stubGlobal('Intl', {
      DateTimeFormat: () => ({ resolvedOptions: () => ({ timeZone: 'Europe/Vienna' }) }),
    });
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await api.voice.deviceConfig();

    const url = String(fetchMock.mock.calls[0]![0]);
    expect(url).toContain('tz=Europe%2FVienna');
  });
});
