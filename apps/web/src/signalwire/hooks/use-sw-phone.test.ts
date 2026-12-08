import type { SignalwireBootstrapDto } from '@pstn-twilio/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  SwCall,
  SwCallEvent,
  SwLinkState,
  SwTransport,
  SwTransportEvents,
} from '../lib/sw-sip';

import {
  initSwPhone,
  releaseSwPhone,
  resetSwPhoneForTests,
  setSwTransportFactoryForTests,
  swPhone,
  useSwPhone,
} from './use-sw-phone';

const api = vi.hoisted(() => ({
  bootstrap: vi.fn(),
  enrollDevice: vi.fn(),
  deviceConfig: vi.fn(),
  credentials: vi.fn(),
  reportDevice: vi.fn(),
  prepare: vi.fn(),
  report: vi.fn(),
  callByIntent: vi.fn(),
  hangup: vi.fn(),
}));
const ringback = vi.hoisted(() => ({ start: vi.fn(), stop: vi.fn() }));

vi.mock('../lib/sw-api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/sw-api')>();
  return { ...actual, swApi: api };
});
vi.mock('../lib/sw-ringback', () => ({
  startSignalwireRingback: ringback.start,
  stopSignalwireRingback: ringback.stop,
}));

const INTENT = '22222222-2222-4222-8222-222222222222';

function bootstrap(
  overrides: Partial<SignalwireBootstrapDto['readiness']> = {},
): SignalwireBootstrapDto {
  return {
    provider: 'SIGNALWIRE',
    user: { id: 'u1', email: 'o@example.test', role: 'OWNER' },
    platform: {
      enabled: true,
      sipConfigured: true,
      carrierConfigured: true,
      inboundAvailable: false,
      recordingAvailable: false,
      wssUrl: 'wss://x',
      sipDomain: 'x',
    },
    settings: {
      doNotDisturb: false,
      ringSeconds: 25,
      defaultCallerIdId: null,
      recordingEnabled: false,
      voicemailEnabled: false,
    },
    callerIds: [],
    devices: [],
    limits: {
      maxCallSeconds: 3600,
      maxConcurrentCalls: 1,
      dailyCallLimit: 50,
      intentTtlSeconds: 300,
    },
    policy: { destinations: '', emergency: '', international: '' },
    readiness: { canRegister: true, canCallPstn: true, blockers: [], ...overrides },
  };
}

class FakeCall implements SwCall {
  listeners: ((event: SwCallEvent) => void)[] = [];
  terminated = false;
  terminate() {
    this.terminated = true;
    this.emit({ type: 'ended', cause: 'Terminated' });
  }
  hold() {}
  unhold() {}
  mute() {}
  sendDtmf() {}
  on(listener: (event: SwCallEvent) => void) {
    this.listeners.push(listener);
  }
  peerConnection() {
    return null;
  }
  emit(event: SwCallEvent) {
    for (const listener of this.listeners) listener(event);
  }
}

class FakeTransport implements SwTransport {
  link: ((state: SwLinkState, detail?: string) => void)[] = [];
  calls: { target: string; intentId: string }[] = [];
  current = new FakeCall();
  registered = false;
  start() {}
  stop() {}
  isRegistered() {
    return this.registered;
  }
  async call(target: string, options: { intentId: string }) {
    this.calls.push({ target, intentId: options.intentId });
    this.current = new FakeCall();
    return this.current;
  }
  on<K extends keyof SwTransportEvents>(event: K, listener: SwTransportEvents[K]) {
    if (event === 'linkState') this.link.push(listener as never);
  }
  setIceServers() {}
  setLink(state: SwLinkState) {
    this.registered = state === 'registered';
    for (const listener of this.link) listener(state);
  }
}

let transport: FakeTransport;

beforeEach(() => {
  resetSwPhoneForTests();
  vi.clearAllMocks();
  transport = new FakeTransport();
  setSwTransportFactoryForTests(() => transport);
  api.bootstrap.mockResolvedValue(bootstrap());
  api.enrollDevice.mockResolvedValue({});
  api.deviceConfig.mockResolvedValue({ iceServers: [], iceServersExpireAt: null });
  api.credentials.mockResolvedValue({
    username: 'sw_X',
    password: 'p',
    realm: 'r',
    wssUrl: 'wss://x',
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    registrationExpirySeconds: 300,
  });
  api.reportDevice.mockResolvedValue({ ok: true });
  api.report.mockResolvedValue({ recorded: true, applied: true, callId: null });
  api.callByIntent.mockResolvedValue({ call: null });
  api.prepare.mockResolvedValue({
    intentId: INTENT,
    kind: 'pstn',
    deviceId: 'd',
    destinationE164: '+13125550123',
    callerIdId: 'c',
    callerIdE164: '+12025550147',
    expiresAt: new Date(Date.now() + 300_000).toISOString(),
    sipTarget: 'sip:+13125550123@sip-signalwire.test.invalid',
  });
});

afterEach(() => {
  setSwTransportFactoryForTests(null);
  resetSwPhoneForTests();
});

describe('SignalWire phone runtime', () => {
  it('does not start SIP when the platform cannot register', async () => {
    api.bootstrap.mockResolvedValue(
      bootstrap({ canRegister: false, blockers: ['not configured'] }),
    );
    const factory = vi.fn(() => transport);
    setSwTransportFactoryForTests(factory);
    await initSwPhone();
    expect(useSwPhone.getState().phase).toBe('blocked');
    expect(factory).not.toHaveBeenCalled();
    expect(api.credentials).not.toHaveBeenCalled();
  });

  it('reports the API as unavailable instead of pretending', async () => {
    api.bootstrap.mockRejectedValue(
      new Error('The SignalWire API could not be reached. It may not be deployed yet.'),
    );
    await initSwPhone();
    expect(useSwPhone.getState()).toMatchObject({ phase: 'unavailable', link: 'idle' });
  });

  it('is "registered" only after the call server says so', async () => {
    await initSwPhone();
    expect(useSwPhone.getState().phase).toBe('ready');
    expect(useSwPhone.getState().link).not.toBe('registered');
    transport.setLink('connected');
    expect(useSwPhone.getState().link).toBe('connected');
    transport.setLink('registered');
    expect(useSwPhone.getState().link).toBe('registered');
  });

  it('refuses emergency and international numbers before asking the API', async () => {
    await initSwPhone();
    transport.setLink('registered');
    await swPhone.callNumber('911');
    expect(useSwPhone.getState().call.state).toBe('failed');
    await swPhone.callNumber('+44 20 7183 8750');
    expect(api.prepare).not.toHaveBeenCalled();
    expect(transport.calls).toEqual([]);
  });

  it('places an authorized call and follows ringing → early media → answer → end', async () => {
    await initSwPhone();
    transport.setLink('registered');
    await swPhone.callNumber('(312) 555-0123');
    expect(api.prepare).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'pstn', destination: '(312) 555-0123' }),
    );
    expect(transport.calls).toEqual([
      { target: 'sip:+13125550123@sip-signalwire.test.invalid', intentId: INTENT },
    ]);
    expect(useSwPhone.getState().call.state).toBe('calling');

    transport.current.emit({ type: 'progress', statusCode: 180, earlyMedia: false });
    expect(useSwPhone.getState().call.state).toBe('ringing');
    expect(ringback.start).toHaveBeenCalledTimes(1);

    transport.current.emit({ type: 'progress', statusCode: 183, earlyMedia: true });
    expect(useSwPhone.getState().call.state).toBe('early_media');
    expect(ringback.stop).toHaveBeenCalled();
    // A later 180 must not restart our ringback over the carrier's audio.
    transport.current.emit({ type: 'progress', statusCode: 180, earlyMedia: false });
    expect(ringback.start).toHaveBeenCalledTimes(1);
    expect(useSwPhone.getState().call.answeredAt).toBeNull();

    transport.current.emit({ type: 'accepted' });
    expect(useSwPhone.getState().call.state).toBe('active');
    expect(useSwPhone.getState().call.answeredAt).not.toBeNull();

    swPhone.hangup();
    expect(transport.current.terminated).toBe(true);
    expect(useSwPhone.getState().call.state).toBe('ended');

    const events = api.report.mock.calls.map((call) => call[0].event);
    expect(events).toEqual(['invite_sent', 'ringing', 'early_media', 'answered', 'ended']);
    const seqs = api.report.mock.calls.map((call) => call[0].seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
  });

  it('explains a carrier failure in plain words', async () => {
    await initSwPhone();
    transport.setLink('registered');
    await swPhone.callNumber('3125550123');
    transport.current.emit({
      type: 'failed',
      cause: 'Busy',
      statusCode: 486,
      reasonPhrase: 'Busy Here',
    });
    const call = useSwPhone.getState().call;
    expect(call.state).toBe('failed');
    expect(call.notice).toMatch(/busy/i);
    expect(api.report).toHaveBeenLastCalledWith(
      expect.objectContaining({ event: 'failed', sipCode: 486 }),
    );
  });

  it('shows an API refusal (for example the do-not-call list) and places nothing', async () => {
    await initSwPhone();
    transport.setLink('registered');
    api.prepare.mockRejectedValue(
      new Error('This number is on the do-not-call list and cannot be dialed.'),
    );
    await swPhone.callNumber('3125550123');
    expect(useSwPhone.getState().call).toMatchObject({
      state: 'failed',
      notice: 'This number is on the do-not-call list and cannot be dialed.',
    });
    expect(transport.calls).toEqual([]);
  });

  it('will not dial while unregistered', async () => {
    await initSwPhone();
    await swPhone.callNumber('3125550123');
    expect(useSwPhone.getState().call.notice).toMatch(/Not registered/);
    expect(api.prepare).not.toHaveBeenCalled();
  });

  it('runs the echo test against the call server without a destination', async () => {
    api.prepare.mockResolvedValue({
      intentId: INTENT,
      kind: 'echo',
      deviceId: 'd',
      destinationE164: null,
      callerIdId: null,
      callerIdE164: null,
      expiresAt: '',
      sipTarget: 'sip:9196@sip-signalwire.test.invalid',
    });
    await initSwPhone();
    transport.setLink('registered');
    await swPhone.echoTest();
    expect(api.prepare).toHaveBeenCalledWith(expect.objectContaining({ kind: 'echo' }));
    expect(transport.calls[0]!.target).toBe('sip:9196@sip-signalwire.test.invalid');
  });
});

describe('mount, release, mount (React StrictMode; leaving and returning mid-start)', () => {
  it('runs exactly one transport and ignores late events from the released one', async () => {
    const made: FakeTransport[] = [];
    const stopped = new Set<FakeTransport>();
    setSwTransportFactoryForTests(() => {
      const t = new FakeTransport();
      t.stop = () => {
        stopped.add(t);
      };
      made.push(t);
      return t;
    });

    const first = initSwPhone();
    releaseSwPhone(); // StrictMode cleanup while the first start is still awaiting the API
    const second = initSwPhone();
    await Promise.all([first, second]);

    // The released start never builds a transport, so its credential cannot revoke the live one.
    expect(made).toHaveLength(1);
    const live = made[0]!;
    expect(stopped.has(live)).toBe(false);
    live.setLink('registered');
    expect(useSwPhone.getState().link).toBe('registered');
    expect(useSwPhone.getState().phase).toBe('ready');
  });

  it('a stopped transport that reports late cannot overwrite the live state', async () => {
    const made: FakeTransport[] = [];
    setSwTransportFactoryForTests(() => {
      const t = new FakeTransport();
      made.push(t);
      return t;
    });
    await initSwPhone();
    releaseSwPhone();
    await initSwPhone();
    expect(made).toHaveLength(2);
    const [old, live] = made as [FakeTransport, FakeTransport];
    live.setLink('registered');
    old.setLink('registration-failed'); // late REGISTER answer for the superseded credential
    expect(useSwPhone.getState().link).toBe('registered');
  });
});
