/**
 * The JsSIP adapter against a fake JsSIP that keeps the one behaviour these
 * tests are about: `ua.call()` announces the new session through a synchronous
 * `newRTCSession` event (originator "local") before it returns, and terminating
 * a session that has not been sent yet fails it synchronously.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createJssipTransport } from './sip-transport';

type Listener = (...args: unknown[]) => void;

class FakeSession {
  terminated = false;
  connection = null;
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
  call(_target: string, _options: unknown) {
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

async function startedTransport() {
  const transport = createJssipTransport({
    credentials: {
      username: 'sp_TEST',
      password: 'not-a-real-password',
      realm: 'softphone.invalid',
      wssUrl: 'wss://sip.test.invalid',
    } as never,
  });
  transport.start();
  await vi.dynamicImportSettled();
  expect(created.ua).not.toBeNull();
  return { transport, ua: created.ua! };
}

afterEach(() => {
  created.ua = null;
});

describe('outgoing calls through JsSIP', () => {
  it('keeps the session it just asked JsSIP to create', async () => {
    const { transport, ua } = await startedTransport();
    const call = await transport.call('sip:15555550199@softphone.invalid');
    expect(ua.sessions).toHaveLength(1);
    expect(ua.sessions[0]!.terminated).toBe(false);
    expect(call.direction).toBe('outgoing');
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
