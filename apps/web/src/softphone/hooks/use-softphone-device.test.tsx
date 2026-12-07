import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  isRingbackPlaying,
  resetRingbackForTests,
  startRingback,
  stopRingback,
} from '../lib/ringback';
import type { RemoteCall, RemoteCallEvent, SoftphoneTransport } from '../lib/sip-transport';

import {
  answerSoftphoneCall,
  declineSoftphoneCall,
  getState,
  hangupSoftphoneCall,
  initSoftphone,
  makeSoftphoneCall,
  mapTerminalState,
  resetSoftphoneRuntimeForTests,
  resolveDeviceId,
  subscribe,
  toggleSoftphoneHold,
  toggleSoftphoneMute,
} from './use-softphone-device';

// ---------------------------------------------------------------------------
// Fakes. The production transport is JsSIP; the runtime must be testable without it,
// which is the entire reason `SoftphoneTransport` exists as an interface.
// ---------------------------------------------------------------------------

function fakeCall(overrides: Partial<RemoteCall> = {}): RemoteCall & {
  fire: (event: RemoteCallEvent) => void;
  calls: string[];
} {
  const listeners: Array<(event: RemoteCallEvent) => void> = [];
  const calls: string[] = [];
  const call = {
    id: 'call-1',
    direction: 'outgoing' as const,
    remoteIdentity: '12125550199',
    accept: () => calls.push('accept'),
    reject: () => calls.push('reject'),
    terminate: () => calls.push('terminate'),
    hold: () => calls.push('hold'),
    unhold: () => calls.push('unhold'),
    mute: (muted: boolean) => calls.push(muted ? 'mute' : 'unmute'),
    sendDtmf: (digits: string) => calls.push(`dtmf:${digits}`),
    on: (listener: (event: RemoteCallEvent) => void) => listeners.push(listener),
    streams: () => ({ local: null, remote: null }),
    replaceMicrophone: async () => {
      calls.push('replace-mic');
    },
    fire: (event: RemoteCallEvent) => listeners.forEach((listener) => listener(event)),
    calls,
    ...overrides,
  };
  return call;
}

function fakeTransport(
  call: RemoteCall,
  options: { autoRegister?: boolean } = {},
): SoftphoneTransport & {
  fireLink: (state: string, detail?: string) => void;
  fireIncoming: (incoming: RemoteCall) => void;
  fireError: (error: { code: string; message: string }) => void;
  invited: string[];
  registrations: number;
  started: boolean;
} {
  const listeners = new Map<string, Set<(...args: never[]) => void>>();
  const invited: string[] = [];
  let registrations = 0;

  const transport = {
    started: false,
    invited,
    get registrations() {
      return registrations;
    },
    start() {
      transport.started = true;
      // A real stack reports "registered" asynchronously; so does this one, unless
      // the test is specifically about the not-yet-registered window.
      if (options.autoRegister !== false) {
        queueMicrotask(() => transport.fireLink('registered'));
      }
    },
    stop() {
      transport.started = false;
    },
    register() {
      registrations += 1;
    },
    unregister() {
      registrations += 1;
    },
    isRegistered: () => true,
    async call(uri: string) {
      invited.push(uri);
      return call;
    },
    on(event: string, listener: (...args: never[]) => void) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(listener);
    },
    off(event: string, listener: (...args: never[]) => void) {
      listeners.get(event)?.delete(listener);
    },
    setIceServers() {
      /* no-op */
    },
    fireLink(state: string, detail?: string) {
      for (const listener of listeners.get('linkState') ?? []) {
        (listener as unknown as (s: string, d?: string) => void)(state, detail);
      }
    },
    fireIncoming(incoming: RemoteCall) {
      for (const listener of listeners.get('incoming') ?? []) {
        (listener as unknown as (c: RemoteCall) => void)(incoming);
      }
    },
    fireError(error: { code: string; message: string }) {
      for (const listener of listeners.get('error') ?? []) {
        (listener as unknown as (e: { code: string; message: string }) => void)(error);
      }
    },
  };
  return transport as unknown as typeof transport;
}

const BOOTSTRAP_READY = {
  ready: true,
  blockedBy: [] as string[],
  settings: {
    enabled: true,
    ringSeconds: 25,
    doNotDisturb: false,
    doNotDisturbUntil: null,
    voicemailEnabled: true,
    voicemailMaxSeconds: 120,
    maxConcurrentCalls: 2,
    maxCallMinutes: 60,
    maxDailyMinutes: 300,
    deviceLimit: 8,
    recordingEnabled: false,
  },
  numbers: [
    {
      id: '11111111-1111-4111-8111-111111111111',
      provider: 'BULKVS' as const,
      phoneNumberE164: '+16672206726',
      friendlyName: 'Main',
      countryCode: 'US',
      capabilitiesVoice: true,
      capabilitiesSms: false,
      e911Enabled: false,
      stirShakenEnabled: false,
      recordingPolicy: 'off' as const,
      inboundEnabled: true,
      outboundEnabled: true,
      active: true,
    },
  ],
  devices: [],
  registration: null,
  emergencyNotice: 'Emergency calling is not available on this line.',
  dialingScope: 'nanpa' as const,
  providerLabel: 'FreeSWITCH + BulkVS',
};

const CREDENTIALS = {
  deviceId: 'device-abcdefgh',
  username: 'sp_ABCDEFGHIJKLMNOP',
  password: 'not-a-real-password',
  realm: 'softphone.internal',
  wssUrl: 'wss://sip.example.test',
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  codecPreferences: ['PCMU', 'OPUS'],
  iceServers: [],
  iceCredentialTtlSeconds: 3600,
  registrationExpirySeconds: 300,
  keepaliveSeconds: 20,
};

vi.mock('../lib/softphone-api', () => ({
  softphoneApi: {
    bootstrap: vi.fn(),
    enrollDevice: vi.fn(),
    issueCredential: vi.fn(),
    prepareOutbound: vi.fn(),
    touchDevice: vi.fn(),
    revokeDevice: vi.fn(),
  },
}));

const { softphoneApi } = await import('../lib/softphone-api');

beforeEach(() => {
  resetSoftphoneRuntimeForTests();
  resetRingbackForTests();
  vi.clearAllMocks();
  vi.mocked(softphoneApi.bootstrap).mockResolvedValue(BOOTSTRAP_READY);
  vi.mocked(softphoneApi.enrollDevice).mockResolvedValue({
    id: 'device-abcdefgh',
    name: 'Linux · Chrome',
    platform: 'Linux',
    linkState: null,
    lastSeenAt: new Date().toISOString(),
    lastRegisteredAt: null,
    revokedAt: null,
    credentialExpiresAt: null,
  });
  vi.mocked(softphoneApi.issueCredential).mockResolvedValue(CREDENTIALS);
  vi.mocked(softphoneApi.prepareOutbound).mockResolvedValue({
    intentId: 'intent-1',
    phoneNumberId: BOOTSTRAP_READY.numbers[0]!.id,
    callerIdE164: '+16672206726',
    destinationE164: '+12125550199',
    requestUri: 'sip:12125550199@softphone.internal',
    expiresAt: new Date(Date.now() + 120_000).toISOString(),
    recordCall: false,
  });
  // jsdom has no microphone; treat it as granted for the runtime tests.
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop: () => undefined }] })) },
  });
});

afterEach(() => {
  resetSoftphoneRuntimeForTests();
  resetRingbackForTests();
});

// ---------------------------------------------------------------------------

describe('I1 — the call timer only starts at a confirmed answer', () => {
  it('sets answeredAt only on a confirmation, not on progress', async () => {
    const call = fakeCall();
    const transport = fakeTransport(call);
    await initSoftphone({ transportFactory: () => transport });
    await new Promise((resolve) => setTimeout(resolve, 0));

    await makeSoftphoneCall({
      phoneNumberId: BOOTSTRAP_READY.numbers[0]!.id,
      destination: '2125550199',
    });
    expect(getState().call.state).toBe('calling');
    expect(getState().call.answeredAt).toBeNull();

    call.fire({ type: 'progress' });
    expect(getState().call.state).toBe('ringing');
    expect(getState().call.answeredAt).toBeNull();

    call.fire({ type: 'accepted' });
    expect(getState().call.state).toBe('connecting');
    expect(getState().call.answeredAt).toBeNull();

    call.fire({ type: 'confirmed' });
    expect(getState().call.state).toBe('answered');
    expect(getState().call.answeredAt).not.toBeNull();
  });
});

describe('I2 — link state and call state are independent', () => {
  it('keeps an answered call answered when registration fails', async () => {
    const call = fakeCall();
    const transport = fakeTransport(call);
    await initSoftphone({ transportFactory: () => transport });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await makeSoftphoneCall({
      phoneNumberId: BOOTSTRAP_READY.numbers[0]!.id,
      destination: '2125550199',
    });
    call.fire({ type: 'confirmed' });

    transport.fireLink('registration-failed', 'no response');
    // The portal says "reconnecting": a generic registration failure is transient.
    expect(getState().linkState).toBe('reconnecting');
    expect(getState().call.state).toBe('answered');
  });

  it('reports an authentication rejection as auth-failed and requires the user', async () => {
    const call = fakeCall();
    const transport = fakeTransport(call);
    await initSoftphone({ transportFactory: () => transport });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await makeSoftphoneCall({
      phoneNumberId: BOOTSTRAP_READY.numbers[0]!.id,
      destination: '2125550199',
    });
    call.fire({ type: 'confirmed' });

    // A rejected credential cannot be retried with the same password, so the link
    // state must say so rather than looping on re-registration.
    transport.fireError({
      code: 'sip_auth_failed',
      message: 'The call server rejected this device credential.',
    });
    expect(getState().linkState).toBe('auth-failed');
    expect(getState().manualReconnectRequired).toBe(true);
    // The call itself is untouched.
    expect(getState().call.state).toBe('answered');
  });

  it('keeps the controls available while disconnected', async () => {
    const call = fakeCall();
    const transport = fakeTransport(call);
    await initSoftphone({ transportFactory: () => transport });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await makeSoftphoneCall({
      phoneNumberId: BOOTSTRAP_READY.numbers[0]!.id,
      destination: '2125550199',
    });
    call.fire({ type: 'confirmed' });

    transport.fireLink('disconnected');
    toggleSoftphoneMute();
    expect(getState().call.isMuted).toBe(true);
    expect(call.calls).toContain('mute');
  });
});

describe('outbound authorization', () => {
  it('places the call with the intent the API minted for it', async () => {
    const call = fakeCall();
    const transport = fakeTransport(call);
    const placed = vi.spyOn(transport, 'call');
    await initSoftphone({ transportFactory: () => transport });
    await new Promise((resolve) => setTimeout(resolve, 0));

    await makeSoftphoneCall({
      phoneNumberId: BOOTSTRAP_READY.numbers[0]!.id,
      destination: '2125550199',
    });
    expect(placed).toHaveBeenCalledWith(
      'sip:12125550199@softphone.internal',
      expect.objectContaining({ intentId: 'intent-1' }),
    );
  });
});

describe('I3 — a disconnect never redials', () => {
  it('issues exactly one INVITE for one user action, and only re-registers after', async () => {
    const call = fakeCall();
    const transport = fakeTransport(call);
    await initSoftphone({ transportFactory: () => transport });
    await new Promise((resolve) => setTimeout(resolve, 0));

    await makeSoftphoneCall({
      phoneNumberId: BOOTSTRAP_READY.numbers[0]!.id,
      destination: '2125550199',
    });
    expect(transport.invited).toHaveLength(1);

    // A flapping connection must only ever re-register.
    transport.fireLink('registration-failed');
    transport.fireLink('disconnected');
    transport.fireLink('registration-failed');
    expect(transport.invited).toHaveLength(1);

    // The first backoff step is 1 s; waiting it out proves the recovery path calls
    // `register()` and nothing else.
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    expect(transport.registrations).toBeGreaterThan(0);
    expect(transport.invited).toHaveLength(1);
  }, 15_000);

  it('refuses to place a call before the device has registered', async () => {
    const call = fakeCall();
    const transport = fakeTransport(call, { autoRegister: false });
    await initSoftphone({ transportFactory: () => transport });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(getState().linkState).not.toBe('registered');
    await makeSoftphoneCall({
      phoneNumberId: BOOTSTRAP_READY.numbers[0]!.id,
      destination: '2125550199',
    });
    expect(transport.invited).toHaveLength(0);
    expect(typeof getState().error).toBe('string');
    expect(getState().error).toMatch(/not registered/i);
  });
});

describe('I4 — a call reaches a terminal state only on a SIP event', () => {
  it('does not end a ringing call on its own', async () => {
    const call = fakeCall();
    const transport = fakeTransport(call);
    await initSoftphone({ transportFactory: () => transport });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await makeSoftphoneCall({
      phoneNumberId: BOOTSTRAP_READY.numbers[0]!.id,
      destination: '2125550199',
    });
    call.fire({ type: 'progress' });

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(getState().call.state).toBe('ringing');
  });

  it('reports a failed call with a readable notice and keeps the SIP cause', async () => {
    const call = fakeCall();
    const transport = fakeTransport(call);
    await initSoftphone({ transportFactory: () => transport });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await makeSoftphoneCall({
      phoneNumberId: BOOTSTRAP_READY.numbers[0]!.id,
      destination: '2125550199',
    });

    call.fire({ type: 'failed', cause: 'Rejected', statusCode: 486 });
    expect(getState().call.state).toBe('busy');
    expect(getState().call.notice).toMatch(/busy/i);
  });
});

describe('I5 — exactly one ringback', () => {
  it('is idempotent: starting twice plays one tone', () => {
    startRingback();
    startRingback();
    startRingback();
    expect(isRingbackPlaying()).toBe(true);
  });

  it('stops on a confirmed answer', async () => {
    const call = fakeCall();
    const transport = fakeTransport(call);
    await initSoftphone({ transportFactory: () => transport });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await makeSoftphoneCall({
      phoneNumberId: BOOTSTRAP_READY.numbers[0]!.id,
      destination: '2125550199',
    });
    expect(isRingbackPlaying()).toBe(true);
    call.fire({ type: 'confirmed' });
    expect(isRingbackPlaying()).toBe(false);
  });

  it('stops on a terminal failure', async () => {
    const call = fakeCall();
    const transport = fakeTransport(call);
    await initSoftphone({ transportFactory: () => transport });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await makeSoftphoneCall({
      phoneNumberId: BOOTSTRAP_READY.numbers[0]!.id,
      destination: '2125550199',
    });
    expect(isRingbackPlaying()).toBe(true);
    call.fire({ type: 'failed', cause: 'Busy', statusCode: 486 });
    expect(isRingbackPlaying()).toBe(false);
  });

  it('stops when the user hangs up', async () => {
    const call = fakeCall();
    const transport = fakeTransport(call);
    await initSoftphone({ transportFactory: () => transport });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await makeSoftphoneCall({
      phoneNumberId: BOOTSTRAP_READY.numbers[0]!.id,
      destination: '2125550199',
    });
    hangupSoftphoneCall();
    expect(isRingbackPlaying()).toBe(false);
    expect(call.calls).toContain('terminate');
  });

  it('stop is safe when nothing is playing', () => {
    expect(() => stopRingback()).not.toThrow();
    expect(isRingbackPlaying()).toBe(false);
  });
});

describe('inbound calls', () => {
  async function registeredTransport() {
    const call = fakeCall({ direction: 'incoming' });
    const transport = fakeTransport(call);
    await initSoftphone({ transportFactory: () => transport });
    await new Promise((resolve) => setTimeout(resolve, 0));
    return { call, transport };
  }

  it('surfaces an incoming call with the caller number', async () => {
    const { call, transport } = await registeredTransport();
    transport.fireIncoming(call);
    expect(getState().call.state).toBe('ringing');
    expect(getState().call.direction).toBe('INBOUND');
    expect(getState().call.remoteNumber).toBe('+12125550199');
  });

  it('answers through the transport when the user accepts', async () => {
    const { call, transport } = await registeredTransport();
    transport.fireIncoming(call);
    answerSoftphoneCall();
    expect(call.calls).toContain('accept');
    call.fire({ type: 'confirmed' });
    expect(getState().call.state).toBe('answered');
  });

  it('declines with 486 so the caller keeps ringing elsewhere', async () => {
    const { call, transport } = await registeredTransport();
    transport.fireIncoming(call);
    declineSoftphoneCall();
    expect(call.calls).toContain('reject');
    expect(getState().call.state).toBe('declined');
  });

  it('rejects a second incoming call instead of managing two', async () => {
    const { call, transport } = await registeredTransport();
    transport.fireIncoming(call);
    const second = fakeCall({ id: 'call-2', direction: 'incoming' });
    transport.fireIncoming(second);
    expect(second.calls).toContain('reject');
    expect(getState().diagnosticNote).toMatch(/second incoming call/i);
  });
});

describe('hold and mute', () => {
  it('tracks hold state and returns to answered on resume', async () => {
    const call = fakeCall();
    const transport = fakeTransport(call);
    await initSoftphone({ transportFactory: () => transport });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await makeSoftphoneCall({
      phoneNumberId: BOOTSTRAP_READY.numbers[0]!.id,
      destination: '2125550199',
    });
    call.fire({ type: 'confirmed' });

    toggleSoftphoneHold();
    expect(getState().call.state).toBe('held');
    expect(getState().call.isHeld).toBe(true);

    toggleSoftphoneHold();
    expect(getState().call.state).toBe('answered');
    expect(getState().call.isHeld).toBe(false);
  });
});

describe('terminal state mapping', () => {
  it.each([
    [486, 'busy'],
    [603, 'declined'],
    [488, 'failed'],
    [404, 'failed'],
    [503, 'failed'],
  ])('maps SIP %i to %s rather than a generic failure', (code, expected) => {
    expect(mapTerminalState('unknown', code, 'failed').state).toBe(expected);
  });

  it('explains a codec mismatch instead of saying "call failed"', () => {
    expect(mapTerminalState('unknown', 488, 'failed').notice).toMatch(/codec/i);
  });

  it('says it does not know rather than inventing a cause', () => {
    expect(mapTerminalState('something-new', undefined, 'failed').notice).toMatch(
      /no further detail/i,
    );
  });
});

describe('bootstrap gates', () => {
  it('explains exactly what is missing when the server is not ready', async () => {
    vi.mocked(softphoneApi.bootstrap).mockResolvedValue({
      ...BOOTSTRAP_READY,
      ready: false,
      blockedBy: ['SOFTPHONE_WSS_URL is not set.'],
    });
    const bootstrap = await initSoftphone();
    expect(bootstrap?.ready).toBe(false);
    expect(getState().linkState).toBe('disabled');
    expect(getState().diagnosticNote).toContain('SOFTPHONE_WSS_URL');
    expect(softphoneApi.issueCredential).not.toHaveBeenCalled();
  });

  it('registers without a phone number when only calling is blocked', async () => {
    vi.mocked(softphoneApi.bootstrap).mockResolvedValue({
      ...BOOTSTRAP_READY,
      ready: false,
      registrationReady: true,
      numbers: [],
      blockedBy: ['No phone number is owned by this account yet.'],
    });
    const bootstrap = await initSoftphone();
    expect(bootstrap?.ready).toBe(false);
    expect(softphoneApi.issueCredential).toHaveBeenCalledTimes(1);
    expect(getState().linkState).not.toBe('disabled');
    expect(getState().diagnosticNote).toContain('No phone number');
  });

  it('does not register when the server says registration itself is blocked', async () => {
    vi.mocked(softphoneApi.bootstrap).mockResolvedValue({
      ...BOOTSTRAP_READY,
      ready: false,
      registrationReady: false,
      blockedBy: ['This account does not have softphone access.'],
    });
    await initSoftphone();
    expect(getState().linkState).toBe('disabled');
    expect(softphoneApi.issueCredential).not.toHaveBeenCalled();
  });

  it('falls back to the default microphone when the remembered one is gone', async () => {
    window.localStorage.setItem('pstn-twilio.softphone.microphone', 'unplugged-headset');
    resetSoftphoneRuntimeForTests();
    const getUserMedia = vi.fn(async (constraints: MediaStreamConstraints) => {
      const audio = constraints.audio as { deviceId?: unknown } | boolean;
      if (typeof audio === 'object' && audio.deviceId) {
        throw Object.assign(new Error('Requested device not found'), {
          name: 'OverconstrainedError',
        });
      }
      return { getTracks: () => [{ stop: () => undefined }] };
    });
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia },
    });
    try {
      await initSoftphone();
      expect(getUserMedia).toHaveBeenCalledTimes(2);
      expect(getState().micPermission).toBe('granted');
      expect(getState().selectedInputId).toBeNull();
      expect(window.localStorage.getItem('pstn-twilio.softphone.microphone')).toBeNull();
      expect(getState().diagnosticNote).toMatch(/not available; using the system default/);
      expect(softphoneApi.issueCredential).toHaveBeenCalledTimes(1);
    } finally {
      window.localStorage.removeItem('pstn-twilio.softphone.microphone');
    }
  });

  it('does not retry with another microphone when permission is denied', async () => {
    window.localStorage.setItem('pstn-twilio.softphone.microphone', 'some-mic');
    resetSoftphoneRuntimeForTests();
    const getUserMedia = vi.fn(async () =>
      Promise.reject(Object.assign(new Error('denied'), { name: 'NotAllowedError' })),
    );
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia },
    });
    try {
      await initSoftphone();
      expect(getUserMedia).toHaveBeenCalledTimes(1);
      expect(getState().micPermission).toBe('denied');
      expect(softphoneApi.issueCredential).not.toHaveBeenCalled();
    } finally {
      window.localStorage.removeItem('pstn-twilio.softphone.microphone');
    }
  });

  it('does not mint a credential when the microphone is refused', async () => {
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: vi.fn(async () => Promise.reject(new Error('Permission denied'))) },
    });
    await initSoftphone();
    expect(getState().linkState).toBe('media-unavailable');
    expect(softphoneApi.issueCredential).not.toHaveBeenCalled();
  });
});

describe('store plumbing', () => {
  it('notifies subscribers and returns an unsubscribe', async () => {
    const listener = vi.fn();
    const unsubscribe = subscribe(listener);
    await initSoftphone();
    expect(listener).toHaveBeenCalled();
    unsubscribe();
    const after = listener.mock.calls.length;
    await initSoftphone();
    expect(listener.mock.calls.length).toBe(after);
  });

  it('generates one stable device id per browser', () => {
    const first = resolveDeviceId();
    const second = resolveDeviceId();
    expect(first).toBe(second);
    expect(first).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
  });
});
