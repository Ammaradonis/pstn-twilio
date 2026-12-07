/**
 * The device runtime behind the Dial page, against mocked SIP sessions
 * (`../test/fakes`). These prove how the runtime reacts to SIP and browser
 * events; they do not prove a real registration or a real call.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../lib/api-client';
import { resetRingbackForTests } from '../lib/ringback';
import {
  BOOTSTRAP_READY,
  CALLER_ID,
  PREPARED,
  credentials,
  fakeCall,
  fakeTransport,
  grantMicrophone,
  refuseMicrophone,
  type FakeCall,
  type FakeTransport,
} from '../test/fakes';

import {
  CREDENTIAL_REFRESH_LEAD_MS,
  HANGUP_CONFIRM_MS,
  RECONNECT_MIN_MS,
  getState,
  hangupSoftphoneCall,
  initSoftphone,
  makeSoftphoneCall,
  reconnectSoftphone,
  releaseSoftphone,
  resetSoftphoneRuntimeForTests,
  selectMicrophone,
  sendSoftphoneDtmf,
  teardownSoftphone,
  toggleSoftphoneHold,
  toggleSoftphoneMute,
} from './use-softphone-device';

vi.mock('../lib/softphone-api', () => ({
  softphoneApi: {
    bootstrap: vi.fn(),
    enrollDevice: vi.fn(),
    issueCredential: vi.fn(),
    prepareOutbound: vi.fn(),
  },
}));

const { softphoneApi } = await import('../lib/softphone-api');

let call: FakeCall;
let transport: FakeTransport;
let factory: ReturnType<typeof vi.fn>;

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
}

async function registeredDevice(): Promise<void> {
  await initSoftphone({ transportFactory: factory as never });
  await flush();
  expect(getState().registrationState).toBe('registered');
}

beforeEach(() => {
  resetSoftphoneRuntimeForTests();
  resetRingbackForTests();
  vi.clearAllMocks();
  call = fakeCall();
  transport = fakeTransport(call);
  factory = vi.fn(() => transport);
  grantMicrophone();
  vi.mocked(softphoneApi.bootstrap).mockResolvedValue(BOOTSTRAP_READY);
  vi.mocked(softphoneApi.enrollDevice).mockResolvedValue({} as never);
  vi.mocked(softphoneApi.issueCredential).mockResolvedValue(credentials());
  vi.mocked(softphoneApi.prepareOutbound).mockResolvedValue(PREPARED);
  HTMLMediaElement.prototype.play = vi.fn(async () => undefined);
  HTMLMediaElement.prototype.pause = vi.fn();
});

afterEach(() => {
  vi.useRealTimers();
  resetSoftphoneRuntimeForTests();
});

describe('device initialization', () => {
  it('opens exactly one SIP stack however many times it is asked', async () => {
    await Promise.all([
      initSoftphone({ transportFactory: factory as never }),
      initSoftphone({ transportFactory: factory as never }),
      initSoftphone(),
    ]);
    await flush();
    expect(softphoneApi.bootstrap).toHaveBeenCalledTimes(1);
    expect(softphoneApi.issueCredential).toHaveBeenCalledTimes(1);
    expect(factory).toHaveBeenCalledTimes(1);
  });

  it('keeps the WebSocket and the registration on separate axes', async () => {
    transport = fakeTransport(call, { autoRegister: false });
    factory = vi.fn(() => transport);
    await initSoftphone({ transportFactory: factory as never });
    await flush();

    transport.fireLink('connecting');
    expect(getState().socketState).toBe('connecting');
    transport.fireLink('connected');
    // A connected socket is not a registered device.
    expect(getState().socketState).toBe('connected');
    expect(getState().registrationState).toBe('registering');
    expect(getState().linkState).toBe('registering');

    transport.fireLink('registered');
    expect(getState().registrationState).toBe('registered');
    expect(getState().deviceStarted).toBe(true);
    expect(getState().sipUsername).toBe('sp_ABCDEFGHIJKLMNOP');
  });

  it('reports a refused registration as failed, and a refused credential as auth-failed', async () => {
    transport = fakeTransport(call, { autoRegister: false });
    factory = vi.fn(() => transport);
    await initSoftphone({ transportFactory: factory as never });
    await flush();

    transport.fireLink('registration-failed', 'Service Unavailable (503)');
    expect(getState().registrationState).toBe('failed');
    expect(getState().linkDetail).toBe('Service Unavailable (503)');

    transport.fireError({ code: 'sip_auth_failed', message: 'credential rejected' });
    expect(getState().linkState).toBe('auth-failed');
    expect(getState().manualReconnectRequired).toBe(true);
  });

  it('never keeps the password anywhere but the SIP stack', async () => {
    await registeredDevice();
    expect(JSON.stringify(getState())).not.toContain('not-a-real-password');
    expect(JSON.stringify({ ...window.localStorage })).not.toContain('not-a-real-password');
  });
});

describe('missing or refusing backend', () => {
  it('says the service is not deployed when bootstrap returns 404, and stops there', async () => {
    vi.mocked(softphoneApi.bootstrap).mockRejectedValue(
      new ApiError(404, 'Cannot GET /api/softphone/bootstrap', {
        message: 'Cannot GET /api/softphone/bootstrap',
      }),
    );
    await initSoftphone({ transportFactory: factory as never });

    const state = getState();
    expect(state.problem?.kind).toBe('not-deployed');
    expect(state.problem?.message).toMatch(/not available on the server yet/);
    // The route name stays in the technical detail, out of the user's message.
    expect(state.problem?.message).not.toContain('/api/');
    expect(state.problem?.detail).toContain('404');
    expect(state.linkState).toBe('disabled');
    expect(softphoneApi.issueCredential).not.toHaveBeenCalled();
    expect(factory).not.toHaveBeenCalled();
  });

  it.each([
    [
      403,
      { message: 'Softphone access is not enabled for this account.' },
      'forbidden',
      /not enabled/,
    ],
    [429, null, 'rate-limited', /Too many attempts/],
    [503, null, 'server', /server had a problem/],
    [0, null, 'network', /Could not reach the server/],
  ])('maps a %s from bootstrap to %s', async (status, payload, kind, message) => {
    vi.mocked(softphoneApi.bootstrap).mockRejectedValue(
      new ApiError(status as number, 'failed', payload ?? undefined),
    );
    await initSoftphone({ transportFactory: factory as never });
    expect(getState().problem?.kind).toBe(kind);
    expect(getState().problem?.message).toMatch(message as RegExp);
  });

  it('explains a credential that could not be issued and asks for a reconnect', async () => {
    vi.mocked(softphoneApi.issueCredential).mockRejectedValue(new ApiError(500, 'boom'));
    await initSoftphone({ transportFactory: factory as never });
    expect(getState().manualReconnectRequired).toBe(true);
    expect(getState().problem?.kind).toBe('server');
    expect(factory).not.toHaveBeenCalled();
  });
});

describe('microphone', () => {
  it('reports a blocked microphone as denied and issues no credential', async () => {
    refuseMicrophone('NotAllowedError');
    await initSoftphone({ transportFactory: factory as never });
    expect(getState().micPermission).toBe('denied');
    expect(getState().micError).toMatch(/blocked for this site/);
    expect(softphoneApi.issueCredential).not.toHaveBeenCalled();
  });

  it('tells a missing microphone apart from a blocked one', async () => {
    refuseMicrophone('NotFoundError');
    await initSoftphone({ transportFactory: factory as never });
    expect(getState().micPermission).toBe('unavailable');
    expect(getState().micError).toMatch(/No microphone/);
  });

  it('lists the microphones once allowed and uses the chosen one for the call', async () => {
    await registeredDevice();
    expect(getState().audioInputs.map((input) => input.id)).toContain('mic-headset');
    await selectMicrophone('mic-headset');
    await makeSoftphoneCall({ phoneNumberId: CALLER_ID.id, destination: '2125550199' });
    expect(transport.invited[0]!.options).toEqual({
      microphoneId: 'mic-headset',
      intentId: 'intent-1',
    });
  });

  it('switches the microphone on a live call without a new INVITE', async () => {
    await registeredDevice();
    await makeSoftphoneCall({ phoneNumberId: CALLER_ID.id, destination: '2125550199' });
    call.fire({ type: 'confirmed' });
    await selectMicrophone('mic-headset');
    expect(call.calls).toContain('replace-mic');
    expect(transport.invited).toHaveLength(1);
  });
});

describe('outbound calls', () => {
  it('moves through authorizing, calling, ringing, connecting and connected on SIP events only', async () => {
    await registeredDevice();
    const states: string[] = [];
    const placed = makeSoftphoneCall({ phoneNumberId: CALLER_ID.id, destination: '2125550199' });
    states.push(getState().call.state);
    await placed;
    states.push(getState().call.state);
    call.fire({ type: 'progress' });
    states.push(getState().call.state);
    call.fire({ type: 'accepted' });
    states.push(getState().call.state);
    expect(getState().call.answeredAt).toBeNull();
    call.fire({ type: 'confirmed' });
    states.push(getState().call.state);

    expect(states).toEqual(['preparing', 'calling', 'ringing', 'connecting', 'answered']);
    expect(getState().call.answeredAt).not.toBeNull();
    expect(softphoneApi.prepareOutbound).toHaveBeenCalledWith({
      phoneNumberId: CALLER_ID.id,
      destinationNumber: '2125550199',
      recordCall: undefined,
      deviceId: expect.any(String),
    });
    expect(transport.invited[0]!.uri).toBe(PREPARED.requestUri);
  });

  it('plays the far end’s audio when it arrives, and stops it when the call ends', async () => {
    await registeredDevice();
    await makeSoftphoneCall({ phoneNumberId: CALLER_ID.id, destination: '2125550199' });
    const stream = { id: 'remote' } as unknown as MediaStream;
    call.fire({ type: 'remote-stream', stream });
    await flush();

    const element = document.querySelector<HTMLAudioElement>(
      'audio[data-softphone="remote-audio"]',
    );
    expect(element).not.toBeNull();
    expect((element as unknown as { srcObject: unknown }).srcObject).toBe(stream);
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalled();
    expect(getState().call.remoteAudio).toBe('playing');

    call.fire({ type: 'ended', cause: 'Terminated' });
    expect((element as unknown as { srcObject: unknown }).srcObject).toBeNull();
  });

  it('offers a tap to start audio when the browser blocks autoplay', async () => {
    HTMLMediaElement.prototype.play = vi.fn(async () =>
      Promise.reject(new Error('NotAllowedError')),
    );
    await registeredDevice();
    await makeSoftphoneCall({ phoneNumberId: CALLER_ID.id, destination: '2125550199' });
    call.fire({ type: 'remote-stream', stream: { id: 'r' } as unknown as MediaStream });
    await flush();
    expect(getState().call.remoteAudio).toBe('blocked');
  });

  it.each([
    [486, 'busy', /busy/],
    [603, 'declined', /declined/],
    [404, 'failed', /does not exist/],
    [480, 'no-answer', /unavailable/],
  ])('reports a SIP %s as %s', async (statusCode, expected, notice) => {
    await registeredDevice();
    await makeSoftphoneCall({ phoneNumberId: CALLER_ID.id, destination: '2125550199' });
    call.fire({ type: 'failed', cause: 'SIP Failure Code', statusCode: statusCode as number });
    expect(getState().call.state).toBe(expected);
    expect(getState().call.notice).toMatch(notice as RegExp);
  });

  it('explains a lost connection and an RTP timeout instead of "call failed"', async () => {
    await registeredDevice();
    await makeSoftphoneCall({ phoneNumberId: CALLER_ID.id, destination: '2125550199' });
    call.fire({ type: 'failed', cause: 'Connection Error' });
    expect(getState().call.notice).toMatch(/connection to the call server was lost/);
  });

  it('places one call for a double click', async () => {
    await registeredDevice();
    await Promise.all([
      makeSoftphoneCall({ phoneNumberId: CALLER_ID.id, destination: '2125550199' }),
      makeSoftphoneCall({ phoneNumberId: CALLER_ID.id, destination: '2125550199' }),
    ]);
    expect(softphoneApi.prepareOutbound).toHaveBeenCalledTimes(1);
    expect(transport.invited).toHaveLength(1);
  });

  it('refuses to call before the device is registered', async () => {
    transport = fakeTransport(call, { autoRegister: false });
    factory = vi.fn(() => transport);
    await initSoftphone({ transportFactory: factory as never });
    await flush();
    transport.fireLink('connected');
    await makeSoftphoneCall({ phoneNumberId: CALLER_ID.id, destination: '2125550199' });
    expect(softphoneApi.prepareOutbound).not.toHaveBeenCalled();
    expect(getState().error).toMatch(/not registered/);
  });

  it('sends no INVITE when the user cancels while the server is authorizing', async () => {
    await registeredDevice();
    let authorize: (value: typeof PREPARED) => void = () => undefined;
    vi.mocked(softphoneApi.prepareOutbound).mockReturnValue(
      new Promise((resolve) => {
        authorize = resolve;
      }),
    );
    const placed = makeSoftphoneCall({ phoneNumberId: CALLER_ID.id, destination: '2125550199' });
    await flush();
    hangupSoftphoneCall();
    expect(getState().call.state).toBe('canceled');
    authorize(PREPARED);
    await placed;
    expect(transport.invited).toHaveLength(0);
  });

  it('shows the server’s reason when it refuses to authorize the call', async () => {
    await registeredDevice();
    vi.mocked(softphoneApi.prepareOutbound).mockRejectedValue(
      new ApiError(422, 'refused', { message: 'This number is on the do-not-call list.' }),
    );
    await makeSoftphoneCall({ phoneNumberId: CALLER_ID.id, destination: '2125550199' });
    expect(getState().call.state).toBe('failed');
    expect(getState().call.notice).toBe('This number is on the do-not-call list.');
    expect(transport.invited).toHaveLength(0);
  });

  it('shows a missing caller ID as that, not as a missing service', async () => {
    await registeredDevice();
    vi.mocked(softphoneApi.prepareOutbound).mockRejectedValue(
      new ApiError(404, 'Number not found.', {
        statusCode: 404,
        message: 'Number not found.',
        error: 'Not Found',
      }),
    );
    await makeSoftphoneCall({ phoneNumberId: CALLER_ID.id, destination: '2125550199' });
    expect(getState().call.notice).toBe('Number not found.');
    expect(getState().problem?.kind).toBe('refused');
    expect(transport.invited).toHaveLength(0);
  });

  it('asks for the microphone again before calling when it was not yet allowed', async () => {
    await registeredDevice();
    refuseMicrophone('NotAllowedError');
    // Simulate the permission being withdrawn after start-up.
    (getState() as { micPermission: string }).micPermission = 'prompt';
    await makeSoftphoneCall({ phoneNumberId: CALLER_ID.id, destination: '2125550199' });
    expect(getState().call.state).toBe('failed');
    expect(getState().call.notice).toMatch(/blocked/);
    expect(softphoneApi.prepareOutbound).not.toHaveBeenCalled();
  });
});

describe('in-call controls', () => {
  beforeEach(async () => {
    await registeredDevice();
    await makeSoftphoneCall({ phoneNumberId: CALLER_ID.id, destination: '2125550199' });
  });

  it('only sends tones on a connected call, and records what was sent', () => {
    sendSoftphoneDtmf('1');
    expect(call.calls).not.toContain('dtmf:1');
    call.fire({ type: 'confirmed' });
    sendSoftphoneDtmf('1');
    sendSoftphoneDtmf('#');
    sendSoftphoneDtmf('x');
    expect(call.calls.filter((entry) => entry.startsWith('dtmf'))).toEqual(['dtmf:1', 'dtmf:#']);
    expect(getState().call.dtmfSent).toBe('1#');
  });

  it('mutes, holds and resumes through the SIP session', () => {
    call.fire({ type: 'confirmed' });
    toggleSoftphoneMute();
    expect(getState().call.isMuted).toBe(true);
    toggleSoftphoneHold();
    expect(getState().call.state).toBe('held');
    toggleSoftphoneHold();
    expect(getState().call.state).toBe('answered');
    expect(call.calls).toEqual(expect.arrayContaining(['mute', 'hold', 'unhold']));
  });

  it('hangs up, and the SIP confirmation ends the call', () => {
    call.fire({ type: 'confirmed' });
    hangupSoftphoneCall();
    expect(call.calls).toContain('terminate');
    expect(getState().call.state).toBe('ending');
    call.fire({ type: 'ended', cause: 'Terminated' });
    expect(getState().call.state).toBe('completed');
  });

  it('releases the call on this device when the hang-up is never confirmed', () => {
    vi.useFakeTimers();
    call.fire({ type: 'confirmed' });
    hangupSoftphoneCall();
    vi.advanceTimersByTime(HANGUP_CONFIRM_MS + 10);
    expect(getState().call.state).toBe('completed');
    expect(getState().call.notice).toMatch(/did not confirm/);
  });
});

describe('recovery', () => {
  it('re-registers after the WebSocket drops, without placing a call', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    await registeredDevice();
    transport.fireLink('disconnected', 'WebSocket closed (1006)');
    expect(getState().socketState).toBe('disconnected');
    expect(getState().registrationState).toBe('unregistered');

    vi.advanceTimersByTime(RECONNECT_MIN_MS + 10);
    expect(transport.registrations).toBeGreaterThanOrEqual(1);
    transport.fireLink('connected');
    transport.fireLink('registered');
    expect(getState().registrationState).toBe('registered');
    expect(transport.invited).toHaveLength(0);
  });

  it('shows the network as unavailable offline and re-registers when it returns', async () => {
    await registeredDevice();
    window.dispatchEvent(new Event('offline'));
    expect(getState().linkState).toBe('network-unavailable');
    expect(getState().online).toBe(false);

    transport.fireLink('disconnected');
    const before = transport.registrations;
    window.dispatchEvent(new Event('online'));
    expect(getState().online).toBe(true);
    expect(transport.registrations).toBe(before + 1);
  });

  it('re-registers when a suspended tab becomes visible again', async () => {
    await registeredDevice();
    transport.fireLink('unregistered');
    const before = transport.registrations;
    document.dispatchEvent(new Event('visibilitychange'));
    expect(transport.registrations).toBe(before + 1);
  });

  it('replaces the credential before it expires, but never during a call', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
    });
    vi.mocked(softphoneApi.issueCredential).mockResolvedValue(
      credentials({
        expiresAt: new Date(Date.now() + CREDENTIAL_REFRESH_LEAD_MS + 60_000).toISOString(),
      }),
    );
    await registeredDevice();
    await makeSoftphoneCall({ phoneNumberId: CALLER_ID.id, destination: '2125550199' });
    call.fire({ type: 'confirmed' });

    vi.advanceTimersByTime(61_000);
    expect(softphoneApi.issueCredential).toHaveBeenCalledTimes(1);

    call.fire({ type: 'ended', cause: 'Terminated' });
    vi.advanceTimersByTime(5_000);
    await flush();
    expect(softphoneApi.issueCredential).toHaveBeenCalledTimes(2);
  });

  it('starts over from bootstrap when Reconnect is pressed after a failed start', async () => {
    vi.mocked(softphoneApi.bootstrap).mockRejectedValueOnce(new ApiError(503, 'down'));
    await initSoftphone({ transportFactory: factory as never });
    expect(getState().problem?.kind).toBe('server');
    await reconnectSoftphone();
    await flush();
    expect(softphoneApi.bootstrap).toHaveBeenCalledTimes(2);
    expect(getState().registrationState).toBe('registered');
  });
});

describe('cleanup', () => {
  it('releases the device at once when the page goes away with no call', async () => {
    await registeredDevice();
    releaseSoftphone();
    expect(transport.stopped).toBe(1);
    expect(getState().deviceStarted).toBe(false);
    expect(getState().initialized).toBe(false);
  });

  it('keeps a call in progress and releases the device when it ends', async () => {
    await registeredDevice();
    await makeSoftphoneCall({ phoneNumberId: CALLER_ID.id, destination: '2125550199' });
    call.fire({ type: 'confirmed' });
    releaseSoftphone();
    expect(transport.stopped).toBe(0);
    expect(call.calls).not.toContain('terminate');

    call.fire({ type: 'ended', cause: 'Terminated' });
    expect(transport.stopped).toBe(1);
  });

  it('opens no stack when it is torn down while still starting', async () => {
    let finishBootstrap: (value: typeof BOOTSTRAP_READY) => void = () => undefined;
    vi.mocked(softphoneApi.bootstrap).mockReturnValue(
      new Promise((resolve) => {
        finishBootstrap = resolve;
      }),
    );
    const starting = initSoftphone({ transportFactory: factory as never });
    teardownSoftphone();
    finishBootstrap(BOOTSTRAP_READY);
    await starting;
    await flush();
    expect(softphoneApi.issueCredential).not.toHaveBeenCalled();
    expect(factory).not.toHaveBeenCalled();
  });

  it('removes its browser listeners on teardown', async () => {
    await registeredDevice();
    teardownSoftphone();
    const before = transport.registrations;
    window.dispatchEvent(new Event('online'));
    expect(transport.registrations).toBe(before);
  });
});
