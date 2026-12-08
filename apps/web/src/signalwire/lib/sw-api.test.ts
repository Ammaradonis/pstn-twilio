import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useAuthStore } from '../../lib/auth-store';

import { SIGNALWIRE_API_BASE, SignalwireApiError, signalwireErrorText, swApi } from './sw-api';

describe('SignalWire API client', () => {
  beforeEach(() => {
    useAuthStore.setState({ token: 'session-token', status: 'authenticated' });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('targets the separate SignalWire API, never the Twilio API', () => {
    expect(SIGNALWIRE_API_BASE).toMatch(/^https:\/\/signalwire-api\.bestsoftphone\.site\/api$/);
  });

  it('does NOT log the console out on a 401 (unlike the Twilio client)', async () => {
    const logout = vi.spyOn(useAuthStore.getState(), 'logout');
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () => new Response(JSON.stringify({ message: 'Sign in again.' }), { status: 401 }),
      ),
    );
    await expect(swApi.bootstrap()).rejects.toBeInstanceOf(SignalwireApiError);
    expect(logout).not.toHaveBeenCalled();
    expect(useAuthStore.getState().token).toBe('session-token');
  });

  it('sends the session token only as a bearer header', async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) => new Response('{}', { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    await swApi.settings();
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(`${SIGNALWIRE_API_BASE}/signalwire/settings`);
    expect(url).not.toContain('session-token');
    expect((init!.headers as Record<string, string>).Authorization).toBe('Bearer session-token');
  });

  it('turns a network failure into an honest "not reachable" message', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Promise.reject(new TypeError('Failed to fetch'))),
    );
    const error = await swApi.health().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SignalwireApiError);
    expect(signalwireErrorText(error)).toMatch(/could not be reached|Content-Security-Policy/);
  });

  it('passes the API refusal reason through', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              message: { message: 'Emergency numbers are refused.', reason: 'emergency_blocked' },
            }),
            { status: 400 },
          ),
      ),
    );
    const error = (await swApi
      .prepare({ deviceId: 'd', destination: '911' })
      .catch((e: unknown) => e)) as SignalwireApiError;
    expect(error.message).toBe('Emergency numbers are refused.');
    expect(error.reason).toBe('emergency_blocked');
  });
});
