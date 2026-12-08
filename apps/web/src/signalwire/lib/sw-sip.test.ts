import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createSwTransport,
  isSwSipTarget,
  SW_SESSION_TIMER_SECONDS,
  swIntentHeaders,
  wrapSwSession,
  type SwCallEvent,
} from './sw-sip';

type Listener = (...args: unknown[]) => void;

class FakeSession {
  terminated: unknown = null;
  connection = null;
  private listeners = new Map<string, Listener[]>();
  on(event: string, listener: Listener) {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
  }
  emit(event: string, ...args: unknown[]) {
    for (const listener of this.listeners.get(event) ?? []) listener(...args);
  }
  terminate(options?: unknown) {
    this.terminated = options ?? true;
  }
  isEnded() {
    return false;
  }
}

const created: { ua: FakeUa | null } = { ua: null };
class FakeUa {
  callTargets: string[] = [];
  callOptions: Record<string, unknown>[] = [];
  private listeners = new Map<string, Listener[]>();
  constructor(public config: Record<string, unknown>) {
    created.ua = this;
  }
  on(event: string, listener: Listener) {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
  }
  emit(event: string, ...args: unknown[]) {
    for (const listener of this.listeners.get(event) ?? []) listener(...args);
  }
  start() {}
  stop() {}
  removeAllListeners() {
    this.listeners.clear();
  }
  call(target: string, options: Record<string, unknown>) {
    this.callTargets.push(target);
    this.callOptions.push(options);
    const session = new FakeSession();
    this.emit('newRTCSession', { session, originator: 'local' });
    return session;
  }
}

vi.mock('jssip', () => ({
  UA: FakeUa,
  WebSocketInterface: class {
    constructor(public url: string) {}
  },
}));

const INTENT = '22222222-2222-4222-8222-222222222222';

async function started() {
  const transport = createSwTransport({
    credentials: {
      username: 'sw_ABCDEFGHIJKLMNOPQRST',
      password: 'test-only',
      realm: 'sip-signalwire.test.invalid',
      wssUrl: 'wss://sip-signalwire.test.invalid:7443',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      registrationExpirySeconds: 300,
    },
    iceServers: [
      { urls: 'turn:turn-signalwire.test.invalid:3478', username: 'u', credential: 'c' },
    ],
  });
  transport.start();
  await vi.dynamicImportSettled();
  return { transport, ua: created.ua! };
}

afterEach(() => {
  created.ua = null;
});

describe('SignalWire SIP transport', () => {
  it('sends the intent as X-SW-Intent, and only a UUID', () => {
    expect(swIntentHeaders(INTENT)).toEqual([`X-SW-Intent: ${INTENT}`]);
    expect(swIntentHeaders('x\r\nX-Evil: 1')).toEqual([]);
    expect(swIntentHeaders(undefined)).toEqual([]);
  });

  it('dials only targets the API minted', () => {
    expect(isSwSipTarget('sip:+13125550123@sip-signalwire.bestsoftphone.site')).toBe(true);
    expect(isSwSipTarget('sip:9196@sip-signalwire.bestsoftphone.site')).toBe(true);
    expect(isSwSipTarget('sip:911@x')).toBe(true); // shape only; the switch refuses it without an intent
    expect(isSwSipTarget('sip:+442071838750@x')).toBe(false);
    expect(isSwSipTarget('sip:alice@evil.example')).toBe(false);
    expect(isSwSipTarget('tel:+13125550123')).toBe(false);
  });

  it('registers as the device credential with SignalWire-specific identity', async () => {
    const { ua } = await started();
    expect(ua.config.uri).toBe('sip:sw_ABCDEFGHIJKLMNOPQRST@sip-signalwire.test.invalid');
    expect(ua.config.user_agent).toBe('bestsoftphone-signalwire');
    expect(ua.config.register_expires).toBe(300);
  });

  it('places a call with the intent header and a 120 s session timer, without cancelling it', async () => {
    const { transport, ua } = await started();
    await transport.call('sip:+13125550123@sip-signalwire.test.invalid', { intentId: INTENT });
    expect(ua.callTargets).toEqual(['sip:+13125550123@sip-signalwire.test.invalid']);
    expect(ua.callOptions[0]!.extraHeaders).toEqual([`X-SW-Intent: ${INTENT}`]);
    expect(ua.callOptions[0]!.sessionTimersExpires).toBe(SW_SESSION_TIMER_SECONDS);
    expect(SW_SESSION_TIMER_SECONDS).toBeGreaterThanOrEqual(120);
  });

  it('refuses to dial without a valid intent or to an unauthorized target', async () => {
    const { transport, ua } = await started();
    await expect(
      transport.call('sip:+13125550123@x.invalid', { intentId: 'nope' }),
    ).rejects.toThrow(/authorization/);
    await expect(transport.call('sip:alice@x.invalid', { intentId: INTENT })).rejects.toThrow(
      /did not authorize/,
    );
    expect(ua.callTargets).toEqual([]);
  });

  it('declines inbound calls (no inbound number exists yet)', async () => {
    const { ua } = await started();
    const session = new FakeSession();
    ua.emit('newRTCSession', { session, originator: 'remote' });
    expect(session.terminated).toMatchObject({ status_code: 480 });
  });

  it('reports registration failures with the SIP status', async () => {
    const { transport, ua } = await started();
    const states: string[] = [];
    const errors: string[] = [];
    transport.on('linkState', (state) => states.push(state));
    transport.on('error', (error) => errors.push(error.code));
    ua.emit('registered');
    expect(transport.isRegistered()).toBe(true);
    ua.emit('registrationFailed', { cause: 'Rejected', response: { status_code: 403 } });
    expect(states).toEqual(['registered', 'registration-failed']);
    expect(errors).toEqual(['sip_auth_failed']);
    expect(transport.isRegistered()).toBe(false);
  });
});

describe('call progress: ringing versus early media', () => {
  function wrapped() {
    const session = new FakeSession();
    const call = wrapSwSession(session, () => undefined);
    const events: SwCallEvent[] = [];
    call.on((event) => events.push(event));
    return { session, events };
  }

  it('treats a 180 as ringing (the portal plays ringback)', () => {
    const { session, events } = wrapped();
    session.emit('progress', { response: { status_code: 180, body: '' } });
    expect(events).toEqual([{ type: 'progress', statusCode: 180, earlyMedia: false }]);
  });

  it('treats a 183 with SDP as early media (the carrier’s audio plays instead)', () => {
    const { session, events } = wrapped();
    session.emit('progress', { response: { status_code: 183, body: 'v=0\r\n' } });
    expect(events).toEqual([{ type: 'progress', statusCode: 183, earlyMedia: true }]);
  });

  it('carries the SIP status and reason of a failure', () => {
    const { session, events } = wrapped();
    session.emit('failed', {
      cause: 'Busy',
      message: { status_code: 486, reason_phrase: 'Busy Here' },
    });
    expect(events).toEqual([
      { type: 'failed', cause: 'Busy', statusCode: 486, reasonPhrase: 'Busy Here' },
    ]);
  });
});
