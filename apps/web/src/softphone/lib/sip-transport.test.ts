/**
 * The JsSIP adapter against a fake JsSIP that keeps the one behaviour these
 * tests are about: `ua.call()` announces the new session through a synchronous
 * `newRTCSession` event (originator "local") before it returns, and terminating
 * a session that has not been sent yet fails it synchronously.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  ICE_MAX_WAIT_MS,
  ICE_RELAY_GRACE_MS,
  SESSION_TIMER_SECONDS,
  createJssipTransport,
  installIceReadyPolicy,
} from './sip-transport';

type Listener = (...args: unknown[]) => void;

class FakeSession {
  terminated = false;
  connection = null;
  answeredWith: unknown = undefined;
  remote_identity = { uri: { user: '15555550123' } };
  answer(options: unknown) {
    this.answeredWith = options;
  }
  private listeners = new Map<string, Listener[]>();
  on(event: string, listener: Listener) {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
  }
  emit(event: string, ...args: unknown[]) {
    for (const listener of this.listeners.get(event) ?? []) listener(...args);
  }
  terminate() {
    this.terminated = true;
    this.emit('failed', { originator: 'local', cause: 'Canceled' });
  }
  isEnded() {
    return this.terminated;
  }
}

const created: { ua: FakeUa | null } = { ua: null };

class FakeUa {
  sessions: FakeSession[] = [];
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
  register() {}
  unregister() {}
  removeAllListeners() {
    this.listeners.clear();
  }
  callOptions: unknown[] = [];
  call(_target: string, options: unknown) {
    this.callOptions.push(options);
    const session = new FakeSession();
    this.sessions.push(session);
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

const ICE_SERVERS = [
  { urls: ['stun:turn.test.invalid:3478'] },
  { urls: ['turn:turn.test.invalid:3478?transport=udp'], username: 'u', credential: 'c' },
];

async function startedTransport() {
  const transport = createJssipTransport({
    credentials: {
      username: 'sp_TEST',
      password: 'not-a-real-password',
      realm: 'softphone.invalid',
      wssUrl: 'wss://sip.test.invalid',
    } as never,
    iceServers: ICE_SERVERS,
  });
  transport.start();
  await vi.dynamicImportSettled();
  expect(created.ua).not.toBeNull();
  return { transport, ua: created.ua! };
}

afterEach(() => {
  created.ua = null;
});

describe('ICE readiness: the SDP is never held for a slow gather', () => {
  function session() {
    const s = new FakeSession();
    installIceReadyPolicy(s as never);
    return s;
  }
  const candidate = (type: string) => ({
    type,
    candidate: `candidate:1 1 udp 1 1.2.3.4 9 typ ${type}`,
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends at once when a relay candidate arrives', () => {
    vi.useFakeTimers();
    const s = session();
    const ready = vi.fn();
    s.emit('icecandidate', { candidate: candidate('host'), ready });
    expect(ready).not.toHaveBeenCalled();
    s.emit('icecandidate', { candidate: candidate('relay'), ready });
    expect(ready).toHaveBeenCalledTimes(1);
    s.emit('icecandidate', { candidate: candidate('relay'), ready });
    vi.advanceTimersByTime(ICE_MAX_WAIT_MS * 2);
    expect(ready).toHaveBeenCalledTimes(1);
  });

  it('gives a relay a short grace after a server-reflexive candidate', () => {
    vi.useFakeTimers();
    const s = session();
    const ready = vi.fn();
    s.emit('icecandidate', { candidate: candidate('srflx'), ready });
    vi.advanceTimersByTime(ICE_RELAY_GRACE_MS - 1);
    expect(ready).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(ready).toHaveBeenCalledTimes(1);
  });

  it('never waits longer than the cap, even with host candidates only', () => {
    vi.useFakeTimers();
    const s = session();
    const ready = vi.fn();
    s.emit('icecandidate', { candidate: candidate('host'), ready });
    vi.advanceTimersByTime(ICE_MAX_WAIT_MS - 1);
    expect(ready).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(ready).toHaveBeenCalledTimes(1);
  });

  it('reads the type from the candidate line when the type field is absent', () => {
    const s = session();
    const ready = vi.fn();
    s.emit('icecandidate', {
      candidate: { candidate: 'candidate:9 1 udp 5 5.6.7.8 3478 typ relay raddr 0.0.0.0' },
      ready,
    });
    expect(ready).toHaveBeenCalledTimes(1);
  });

  it('starts over for a new gathering round, such as a re-INVITE', () => {
    vi.useFakeTimers();
    const s = session();
    const first = vi.fn();
    const second = vi.fn();
    s.emit('icecandidate', { candidate: candidate('relay'), ready: first });
    s.emit('icecandidate', { candidate: candidate('relay'), ready: second });
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('is installed on every session the transport wraps', async () => {
    vi.useFakeTimers();
    const { transport, ua } = await startedTransport();
    await transport.call('sip:15555550199@softphone.invalid');
    const ready = vi.fn();
    ua.sessions[0]!.emit('icecandidate', { candidate: candidate('relay'), ready });
    expect(ready).toHaveBeenCalledTimes(1);
  });
});

describe('incoming calls through JsSIP', () => {
  it('answers with the STUN/TURN servers, so a browser behind NAT gets audio', async () => {
    const { transport, ua } = await startedTransport();
    const incoming = new Promise<{ accept(o?: unknown): void }>((resolve) =>
      transport.on('incoming', (call) => resolve(call as never)),
    );
    const session = new FakeSession();
    ua.emit('newRTCSession', { session, originator: 'remote' });
    (await incoming).accept();
    expect(session.answeredWith).toMatchObject({ pcConfig: { iceServers: ICE_SERVERS } });
  });

  it('answers with servers replaced after the transport started', async () => {
    const { transport, ua } = await startedTransport();
    const renewed = [{ urls: ['turn:turn2.test.invalid:3478'], username: 'u2', credential: 'c2' }];
    transport.setIceServers(renewed);
    const incoming = new Promise<{ accept(o?: unknown): void }>((resolve) =>
      transport.on('incoming', (call) => resolve(call as never)),
    );
    const session = new FakeSession();
    ua.emit('newRTCSession', { session, originator: 'remote' });
    (await incoming).accept();
    expect(session.answeredWith).toMatchObject({ pcConfig: { iceServers: renewed } });
  });
});

describe('outgoing calls through JsSIP', () => {
  it('keeps the session it just asked JsSIP to create', async () => {
    const { transport, ua } = await startedTransport();
    const call = await transport.call('sip:15555550199@softphone.invalid');
    expect(ua.sessions).toHaveLength(1);
    expect(ua.sessions[0]!.terminated).toBe(false);
    expect(call.direction).toBe('outgoing');
  });

  it('sends the call intent as X-Softphone-Intent, so the switch can check it', async () => {
    const { transport, ua } = await startedTransport();
    const intentId = '0b9f6a52-3c1d-4e8f-9a7b-1c2d3e4f5a6b';
    await transport.call('sip:12125550199@softphone.invalid', { intentId });
    expect(ua.callOptions[0]).toMatchObject({ extraHeaders: [`X-Softphone-Intent: ${intentId}`] });
  });

  it('offers a 120 s session timer, the switch minimum, so the INVITE is not refused with 422', async () => {
    const { transport, ua } = await startedTransport();
    await transport.call('sip:12125550199@softphone.invalid');
    expect(SESSION_TIMER_SECONDS).toBe(120);
    expect(ua.callOptions[0]).toMatchObject({ sessionTimersExpires: 120 });
  });

  it('never puts anything but a UUID into the intent header', async () => {
    const { transport, ua } = await startedTransport();
    await transport.call('sip:12125550199@softphone.invalid', {
      intentId: ['x', 'X-Softphone-CallerId: +13105550100'].join(String.fromCharCode(13, 10)),
    });
    await transport.call('sip:12125550199@softphone.invalid');
    expect(ua.callOptions[0]).toMatchObject({ extraHeaders: [] });
    expect(ua.callOptions[1]).toMatchObject({ extraHeaders: [] });
  });

  it('still drops an outgoing session the stack started on its own', async () => {
    const { ua } = await startedTransport();
    const stray = new FakeSession();
    ua.emit('newRTCSession', { session: stray, originator: 'local' });
    expect(stray.terminated).toBe(true);
  });

  it('reports a session that ended while it was being created', async () => {
    const { transport, ua } = await startedTransport();
    ua.call = (target: string, options: unknown) => {
      const session = FakeUa.prototype.call.call(ua, target, options);
      session.terminate();
      return session;
    };
    await expect(transport.call('sip:15555550199@softphone.invalid')).rejects.toThrow(
      /ended before it could be placed/,
    );
  });
});
