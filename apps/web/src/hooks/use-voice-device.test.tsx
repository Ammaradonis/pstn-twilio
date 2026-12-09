import type { CallDto } from '@pstn-twilio/shared';
import { act, render } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { api } from '../lib/api-client';
import { SendLimiter } from '../lib/send-limiter';

import { callOutcomeNotice, useVoiceDevice } from './use-voice-device';

const voiceSdkMock = vi.hoisted(() => ({
  autoRegister: true,
  instances: [] as Array<{
    state: 'destroyed' | 'unregistered' | 'registering' | 'registered';
    edge: string | null;
    register: ReturnType<typeof vi.fn>;
    updateToken: ReturnType<typeof vi.fn>;
    destroy: ReturnType<typeof vi.fn>;
    connect: ReturnType<typeof vi.fn>;
    audio: {
      addProcessor: ReturnType<typeof vi.fn>;
      setAudioConstraints: ReturnType<typeof vi.fn>;
      setInputDevice: ReturnType<typeof vi.fn>;
      unsetInputDevice: ReturnType<typeof vi.fn>;
    };
    options: Record<string, unknown>;
    emit: (event: string, ...args: unknown[]) => void;
  }>,
}));

const mediaMock = vi.hoisted(() => ({
  stopTrack: vi.fn(),
  getUserMedia: vi.fn(),
}));

vi.mock('../lib/api-client', () => ({
  api: {
    voice: {
      token: vi.fn(),
      deviceConfig: vi.fn(),
      prepareOutbound: vi.fn(),
    },
    calls: {
      byOutboundIntent: vi.fn(),
      reportAudio: vi.fn().mockResolvedValue({ recorded: true }),
    },
    recordings: { startTwilioBackup: vi.fn().mockResolvedValue({}) },
  },
}));

const browserRecordingMock = vi.hoisted(() => ({
  record: vi.fn((_call: unknown, _meta: unknown) => true),
}));

vi.mock('../lib/browser-recordings', () => ({
  recordCallInBrowser: (call: unknown, meta: unknown) => browserRecordingMock.record(call, meta),
}));

// Ringback is real audio; the hook's job is only to start and stop it.
const ringbackMock = vi.hoisted(() => ({
  start: vi.fn(),
  stop: vi.fn(),
}));

vi.mock('../lib/outbound-ringback', () => ({
  startOutboundRingback: () => ringbackMock.start(),
  stopOutboundRingback: () => ringbackMock.stop(),
}));

vi.mock('@twilio/voice-sdk', () => {
  class Device {
    state: 'destroyed' | 'unregistered' | 'registering' | 'registered' = 'unregistered';
    // The SDK fills this in from Twilio's 'connected' message.
    edge: string | null = null;
    options: Record<string, unknown>;
    register = vi.fn(async () => {
      if (this.state !== 'unregistered') {
        throw new Error(
          `Attempt to register when device is in state "${this.state}". Must be "unregistered".`,
        );
      }
      this.state = 'registering';
      this.emit('registering');
      if (!voiceSdkMock.autoRegister) await new Promise<void>(() => {});
      this.state = 'registered';
      this.emit('registered');
    });
    updateToken = vi.fn();
    destroy = vi.fn(() => {
      this.state = 'destroyed';
    });
    disconnectAll = vi.fn();
    connect = vi.fn();
    audio = {
      addProcessor: vi.fn().mockResolvedValue(undefined),
      setAudioConstraints: vi.fn().mockResolvedValue(undefined),
      setInputDevice: vi.fn().mockResolvedValue(undefined),
      unsetInputDevice: vi.fn().mockResolvedValue(undefined),
    };

    private readonly handlers = new Map<string, Array<(...args: unknown[]) => void>>();

    constructor(_token: string, options: Record<string, unknown>) {
      this.options = options;
      voiceSdkMock.instances.push(this);
    }

    on(event: string, handler: (...args: unknown[]) => void) {
      const handlers = this.handlers.get(event) ?? [];
      handlers.push(handler);
      this.handlers.set(event, handlers);
    }

    emit(event: string, ...args: unknown[]) {
      for (const handler of this.handlers.get(event) ?? []) handler(...args);
    }
  }

  return { Device };
});

type VoiceHook = ReturnType<typeof useVoiceDevice>;

function Harness({ onChange }: { onChange: (voice: VoiceHook) => void }) {
  const voice = useVoiceDevice();
  useEffect(() => {
    onChange(voice);
  }, [onChange, voice]);
  return null;
}

describe('useVoiceDevice', () => {
  let current: VoiceHook | null = null;

  beforeEach(() => {
    window.localStorage.clear();
    vi.useFakeTimers();
    voiceSdkMock.instances.length = 0;
    voiceSdkMock.autoRegister = true;
    vi.mocked(api.calls.byOutboundIntent).mockResolvedValue(null);
    current = null;
    Object.defineProperty(window, 'RTCPeerConnection', {
      configurable: true,
      value: vi.fn(),
    });
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: mediaMock.getUserMedia },
    });
    mediaMock.stopTrack.mockClear();
    mediaMock.getUserMedia.mockResolvedValue({
      getTracks: () => [{ stop: mediaMock.stopTrack }],
    });
    vi.mocked(api.voice.token).mockResolvedValue({
      token: 'voice.jwt',
      identity: 'user_u1',
      expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    });
    vi.mocked(api.voice.deviceConfig).mockResolvedValue({});
    vi.mocked(api.voice.prepareOutbound).mockResolvedValue({
      outboundIntentId: 'intent1',
      selectedNumberId: 'pn1',
      selectedCallerId: '+15552222222',
      destinationNumber: '+15551111111',
      identity: 'user_u1',
      expiresAt: new Date(Date.now() + 120_000).toISOString(),
      recordCall: true,
    });
  });

  afterEach(() => {
    act(() => current?.destroy());
    Reflect.deleteProperty(document, 'visibilityState');
    Reflect.deleteProperty(navigator, 'onLine');
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  // What Android does to the page: puts it in the background or takes it offline.
  function setPage({ visible, online }: { visible: boolean; online: boolean }) {
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => (visible ? 'visible' : 'hidden'),
    });
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => online });
  }

  it('waits for the SDK to confirm recovery when 31005 fires while the device state is still registered', async () => {
    render(<Harness onChange={(voice) => (current = voice)} />);
    expect(current).not.toBeNull();

    await act(async () => {
      await current!.init();
      await Promise.resolve();
    });

    const device = voiceSdkMock.instances[0];
    expect(device).toBeDefined();
    if (!device) throw new Error('Mock Twilio Device was not created');
    expect(device.register).toHaveBeenCalledTimes(1);
    expect(device.audio.addProcessor).toHaveBeenCalledWith(expect.any(SendLimiter));
    expect(device.state).toBe('registered');

    act(() => {
      device.emit('error', Object.assign(new Error('signaling disconnected'), { code: 31005 }));
    });
    // Idle: the Reconnecting state reports this, not a red error.
    expect(current!.error).toBeNull();
    expect(current!.reconnecting).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });

    // A transport drop does not invalidate the token; pushing one while the
    // socket is down would only make the SDK emit 31009.
    expect(api.voice.token).toHaveBeenCalledTimes(1);
    expect(device.updateToken).not.toHaveBeenCalled();
    expect(device.register).toHaveBeenCalledTimes(1);
    expect(current!.registered).toBe(false);
    expect(current!.reconnecting).toBe(true);

    act(() => {
      device.emit('registered');
    });

    expect(current!.registered).toBe(true);
    expect(current!.error).toBeNull();
  });

  it('passes the nearest edge and signaling recovery options to the Twilio device', async () => {
    vi.mocked(api.voice.deviceConfig).mockResolvedValue({
      codecPreferences: ['opus', 'pcmu'],
      edge: ['frankfurt', 'dublin', 'ashburn'],
      dscp: true,
      closeProtection: true,
      enableImprovedSignalingErrorPrecision: true,
      tokenRefreshMs: 60_000,
      maxCallSignalingTimeoutMs: 30_000,
      audioConstraints: { shouldNotReachTheSdk: true },
    });
    render(<Harness onChange={(voice) => (current = voice)} />);

    await act(async () => {
      await current!.init();
      await Promise.resolve();
    });

    const device = voiceSdkMock.instances[0];
    expect(device).toBeDefined();
    if (!device) throw new Error('Mock Twilio Device was not created');
    expect(device.options).toEqual({
      codecPreferences: ['opus', 'pcmu'],
      // One edge: given the list, the SDK would drift down it on reconnects.
      edge: 'frankfurt',
      dscp: true,
      closeProtection: true,
      enableImprovedSignalingErrorPrecision: true,
      tokenRefreshMs: 60_000,
      maxCallSignalingTimeoutMs: 30_000,
    });
  });

  it('does not push a token into a down socket after 31009 and accepts an SDK recovery event', async () => {
    render(<Harness onChange={(voice) => (current = voice)} />);

    await act(async () => {
      await current!.init();
      await Promise.resolve();
    });

    const device = voiceSdkMock.instances[0];
    expect(device).toBeDefined();
    if (!device) throw new Error('Mock Twilio Device was not created');

    act(() => {
      device.emit('error', Object.assign(new Error('transport unavailable'), { code: 31009 }));
    });
    expect(current!.error).toBeNull();
    expect(current!.reconnecting).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });

    expect(api.voice.token).toHaveBeenCalledTimes(1);
    expect(device.updateToken).not.toHaveBeenCalled();
    expect(device.register).toHaveBeenCalledTimes(1);

    act(() => {
      device.emit('registered');
    });

    expect(current!.registered).toBe(true);
    expect(current!.error).toBeNull();
  });

  it('fetches a fresh token when Twilio rejects the current one', async () => {
    render(<Harness onChange={(voice) => (current = voice)} />);

    await act(async () => {
      await current!.init();
      await Promise.resolve();
    });

    const device = voiceSdkMock.instances[0];
    if (!device) throw new Error('Mock Twilio Device was not created');

    act(() => {
      device.emit('error', Object.assign(new Error('invalid token'), { code: 31204 }));
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });

    expect(api.voice.token).toHaveBeenCalledTimes(2);
    expect(device.updateToken).toHaveBeenCalledWith('voice.jwt');
  });

  it('replaces an idle stale device after eight seconds, again through the nearest edge', async () => {
    vi.mocked(api.voice.deviceConfig).mockResolvedValue({
      edge: ['frankfurt', 'dublin', 'ashburn'],
    });
    render(<Harness onChange={(voice) => (current = voice)} />);

    await act(async () => {
      await current!.init();
      await Promise.resolve();
    });

    const stalledDevice = voiceSdkMock.instances[0];
    expect(stalledDevice).toBeDefined();
    if (!stalledDevice) throw new Error('Mock Twilio Device was not created');

    act(() => {
      stalledDevice.emit(
        'error',
        Object.assign(new Error('transport unavailable'), { code: 31009 }),
      );
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(7_999);
    });

    expect(stalledDevice.destroy).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });

    expect(stalledDevice.destroy).toHaveBeenCalledTimes(1);
    expect(voiceSdkMock.instances).toHaveLength(2);
    expect(voiceSdkMock.instances[1]?.register).toHaveBeenCalledTimes(1);
    // It had registered, so Frankfurt works: the network or Android cut it off.
    expect(voiceSdkMock.instances[1]?.options.edge).toBe('frankfurt');
    expect(current!.registered).toBe(true);
    expect(current!.error).toBeNull();
  });

  it('tries the next edge only after one fails to register, and comes back once it can', async () => {
    vi.mocked(api.voice.deviceConfig).mockResolvedValue({
      edge: ['frankfurt', 'dublin', 'ashburn'],
    });
    voiceSdkMock.autoRegister = false;
    render(<Harness onChange={(voice) => (current = voice)} />);

    await act(async () => {
      await current!.init();
      await Promise.resolve();
    });
    expect(voiceSdkMock.instances[0]?.options.edge).toBe('frankfurt');

    // Frankfurt never registers the Device although the page is visible and online.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(8_000);
    });
    expect(voiceSdkMock.instances).toHaveLength(2);
    const dublin = voiceSdkMock.instances[1]!;
    expect(dublin.options.edge).toBe('dublin');

    act(() => {
      dublin.state = 'registered';
      dublin.emit('registered');
    });
    expect(current!.registered).toBe(true);

    // When Dublin's Device is cut off later, its replacement tries Frankfurt again.
    voiceSdkMock.autoRegister = true;
    act(() => {
      dublin.emit('error', Object.assign(new Error('transport unavailable'), { code: 31009 }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(8_000);
    });
    expect(voiceSdkMock.instances).toHaveLength(3);
    expect(voiceSdkMock.instances[2]?.options.edge).toBe('frankfurt');
    expect(current!.registered).toBe(true);
  });

  it('does not hold a registration that stalled in the background against the edge', async () => {
    vi.mocked(api.voice.deviceConfig).mockResolvedValue({
      edge: ['frankfurt', 'dublin', 'ashburn'],
    });
    voiceSdkMock.autoRegister = false;
    render(<Harness onChange={(voice) => (current = voice)} />);

    await act(async () => {
      await current!.init();
      await Promise.resolve();
    });

    // The user switches to another app while Frankfurt is connecting, then comes back.
    await act(async () => {
      setPage({ visible: false, online: true });
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(2_000);
      setPage({ visible: true, online: true });
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(4_000);
    });

    expect(voiceSdkMock.instances).toHaveLength(2);
    expect(voiceSdkMock.instances[1]?.options.edge).toBe('frankfurt');
  });

  it('does not hold a registration that stalled offline against the edge', async () => {
    vi.mocked(api.voice.deviceConfig).mockResolvedValue({
      edge: ['frankfurt', 'dublin', 'ashburn'],
    });
    voiceSdkMock.autoRegister = false;
    render(<Harness onChange={(voice) => (current = voice)} />);

    await act(async () => {
      await current!.init();
      await Promise.resolve();
    });

    await act(async () => {
      setPage({ visible: true, online: false });
      window.dispatchEvent(new Event('offline'));
      await vi.advanceTimersByTimeAsync(8_000);
    });

    expect(voiceSdkMock.instances).toHaveLength(2);
    expect(voiceSdkMock.instances[1]?.options.edge).toBe('frankfurt');
  });

  it('recreates an idle device that remains registering after eight seconds', async () => {
    render(<Harness onChange={(voice) => (current = voice)} />);

    await act(async () => {
      await current!.init();
      await Promise.resolve();
    });

    const stalledDevice = voiceSdkMock.instances[0];
    expect(stalledDevice).toBeDefined();
    if (!stalledDevice) throw new Error('Mock Twilio Device was not created');
    stalledDevice.state = 'registering';

    act(() => {
      stalledDevice.emit(
        'error',
        Object.assign(new Error('signaling disconnected'), { code: 31005 }),
      );
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(8_000);
    });

    expect(stalledDevice.destroy).toHaveBeenCalledTimes(1);
    expect(voiceSdkMock.instances).toHaveLength(2);
    expect(voiceSdkMock.instances[1]?.register).toHaveBeenCalledTimes(1);
    expect(current!.registered).toBe(true);
    expect(current!.error).toBeNull();
  });

  it('keeps an active call usable through a transient 31005 until the SDK reconnects it', async () => {
    render(<Harness onChange={(voice) => (current = voice)} />);

    await act(async () => {
      await current!.init();
      await Promise.resolve();
    });

    const device = voiceSdkMock.instances[0];
    if (!device) throw new Error('Mock Twilio Device was not created');
    const handlers = new Map<string, (...args: unknown[]) => void>();
    const call = {
      on: vi.fn((event: string, handler: (...args: unknown[]) => void) =>
        handlers.set(event, handler),
      ),
      isMuted: vi.fn().mockReturnValue(false),
      disconnect: vi.fn(),
      sendDigits: vi.fn(),
    };
    device.connect.mockReturnValue(call);

    await act(async () => {
      await current!.makeCall('pn1', '+1 555-111-1111');
    });
    act(() => handlers.get('accept')?.());

    act(() => {
      handlers.get('error')?.(Object.assign(new Error('signaling dropped'), { code: 31005 }));
    });
    expect(current!.active).toBe(true);
    expect(current!.connectionState).toBe('open');
    expect(current!.error).toContain('31005');

    act(() => handlers.get('reconnected')?.());
    expect(current!.error).toBeNull();

    act(() => current!.hangup());
    expect(call.disconnect).toHaveBeenCalledTimes(1);
  });

  // What SDK 2.18 emits when Android closes Chrome's signaling socket (close
  // code 1006) while the user is in another app.
  const androidSocketDrop = () =>
    Object.assign(new Error('ConnectionError (31005): Websocket connection ended'), {
      code: 31005,
      originalError: {
        code: 31005,
        message: "Websocket connection to Twilio's signaling servers were unexpectedly ended.",
        twilioError: { code: 53000 },
      },
    });

  it('treats an app-switch socket drop while idle as reconnecting, not an error', async () => {
    render(<Harness onChange={(voice) => (current = voice)} />);
    await act(async () => {
      await current!.init();
    });
    const device = voiceSdkMock.instances[0]!;
    act(() => device.emit('error', androidSocketDrop()));
    expect(current!.error).toBeNull();
    expect(current!.reconnecting).toBe(true);
    act(() => device.emit('registered'));
    expect(current!.registered).toBe(true);
    expect(current!.error).toBeNull();
  });

  it('keeps a live call through an app-switch socket drop and says what happened', async () => {
    render(<Harness onChange={(voice) => (current = voice)} />);
    await act(async () => {
      await current!.init();
    });
    const device = voiceSdkMock.instances[0]!;
    const handlers = new Map<string, (...args: unknown[]) => void>();
    const call = {
      on: (event: string, handler: (...args: unknown[]) => void) => handlers.set(event, handler),
      disconnect: vi.fn(),
      status: () => 'open',
    };
    device.connect.mockResolvedValue(call);
    await act(async () => {
      await current!.makeCall('pn1', '+442079460018');
    });
    act(() => handlers.get('accept')?.());
    act(() => handlers.get('error')?.(androidSocketDrop()));
    expect(current!.active).toBe(true);
    expect(call.disconnect).not.toHaveBeenCalled();
    expect(current!.error).toContain('53000');
  });

  it('does not hang up a call the SDK keeps open after a 31000 media error', async () => {
    render(<Harness onChange={(voice) => (current = voice)} />);
    await act(async () => {
      await current!.init();
    });
    const device = voiceSdkMock.instances[0]!;
    const handlers = new Map<string, (...args: unknown[]) => void>();
    let status = 'open';
    const call = {
      on: (event: string, handler: (...args: unknown[]) => void) => handlers.set(event, handler),
      disconnect: vi.fn(),
      status: () => status,
    };
    device.connect.mockResolvedValue(call);
    await act(async () => {
      await current!.makeCall('pn1', '+442079460018');
    });
    act(() => handlers.get('accept')?.());
    // Call.ts builds this from the media stream's message, without originalError.
    const mediaError = Object.assign(
      new Error('UnknownError (31000): ICE liveliness checks failed'),
      {
        code: 31000,
        explanation: 'An unknown error has occurred. See error details for more information.',
      },
    );
    act(() => handlers.get('error')?.(mediaError));
    expect(current!.active).toBe(true);
    expect(call.disconnect).not.toHaveBeenCalled();
    expect(current!.error).toContain('ICE liveliness checks failed');

    status = 'closed';
    act(() => handlers.get('error')?.(mediaError));
    expect(current!.active).toBe(false);
    expect(call.disconnect).toHaveBeenCalledTimes(1);
  });

  it('rebuilds the device when the SDK destroys it unexpectedly', async () => {
    render(<Harness onChange={(voice) => (current = voice)} />);

    await act(async () => {
      await current!.init();
      await Promise.resolve();
    });

    const device = voiceSdkMock.instances[0];
    if (!device) throw new Error('Mock Twilio Device was not created');

    await act(async () => {
      device.state = 'destroyed';
      device.emit('destroyed');
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(voiceSdkMock.instances).toHaveLength(2);
    expect(voiceSdkMock.instances[1]?.register).toHaveBeenCalledTimes(1);
    expect(current!.registered).toBe(true);
  });

  it('absorbs unhandled Twilio signaling rejections instead of surfacing them', async () => {
    render(<Harness onChange={(voice) => (current = voice)} />);

    await act(async () => {
      await current!.init();
      await Promise.resolve();
    });

    const event = Object.assign(new Event('unhandledrejection', { cancelable: true }), {
      reason: Object.assign(new Error('re-register failed'), { code: 31005 }),
    });
    act(() => {
      window.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(true);
  });

  it('stops a continuous outage after thirty seconds and supports a manual retry', async () => {
    render(<Harness onChange={(voice) => (current = voice)} />);
    await act(async () => {
      await current!.init();
    });
    const original = voiceSdkMock.instances[0]!;
    voiceSdkMock.autoRegister = false;
    act(() => original.emit('error', { code: 31009, message: 'Transport unavailable' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(current!.recoveryFailed).toBe(true);
    expect(current!.reconnecting).toBe(false);
    expect(current!.error).toContain('within 30 seconds');
    const attempts = voiceSdkMock.instances.length;
    await act(async () => {
      await current!.init();
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(voiceSdkMock.instances).toHaveLength(attempts);
    expect(api.voice.prepareOutbound).not.toHaveBeenCalled();
    voiceSdkMock.autoRegister = true;
    await act(async () => {
      current!.retryConnection();
    });
    expect(current!.registered).toBe(true);
    expect(current!.recoveryFailed).toBe(false);
    expect(current!.error).toBeNull();
  });

  it('recovers initial registration even when register never settles or emits an error', async () => {
    voiceSdkMock.autoRegister = false;
    render(<Harness onChange={(voice) => (current = voice)} />);
    await act(async () => {
      await current!.init();
    });
    expect(current!.registered).toBe(false);
    voiceSdkMock.autoRegister = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(8_000);
    });
    expect(voiceSdkMock.instances).toHaveLength(2);
    expect(current!.registered).toBe(true);
  });

  it('does not mistake stale registered state for recovery when trying to call', async () => {
    render(<Harness onChange={(voice) => (current = voice)} />);
    await act(async () => {
      await current!.init();
    });
    const device = voiceSdkMock.instances[0]!;
    act(() => device.emit('error', { code: 31005, message: 'Connection lost' }));
    await act(async () => {
      await current!.init();
      await current!.makeCall('pn1', '+442079460018');
    });
    expect(current!.registered).toBe(false);
    expect(current!.callNotice).toContain('reconnecting');
    expect(device.connect).not.toHaveBeenCalled();
    expect(api.voice.prepareOutbound).not.toHaveBeenCalled();
  });

  it('keeps a live call and its controls even when registration recovery times out', async () => {
    render(<Harness onChange={(voice) => (current = voice)} />);
    await act(async () => {
      await current!.init();
    });
    const device = voiceSdkMock.instances[0]!;
    const disconnect = vi.fn();
    device.connect.mockResolvedValue({ on: vi.fn(), disconnect, sendDigits: vi.fn() });
    await act(async () => {
      await current!.makeCall('pn1', '+442079460018');
    });
    act(() => device.emit('error', { code: 31005 }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(current!.recoveryFailed).toBe(true);
    expect(current!.active).toBe(true);
    expect(current!.canSendDigits).toBe(true);
    expect(disconnect).not.toHaveBeenCalled();
    expect(device.destroy).not.toHaveBeenCalled();
    act(() => current!.retryConnection());
    expect(device.destroy).not.toHaveBeenCalled();
    act(() => current!.hangup());
    await act(async () => {
      current!.retryConnection();
    });
    expect(current!.registered).toBe(true);
    expect(api.voice.prepareOutbound).toHaveBeenCalledTimes(1);
  });

  it('classifies a 31005 HANGUP wrapper as a terminal call error and confirms no answer', async () => {
    render(<Harness onChange={(voice) => (current = voice)} />);
    await act(async () => {
      await current!.init();
    });
    const device = voiceSdkMock.instances[0]!;
    const handlers = new Map<string, (...args: unknown[]) => void>();
    device.connect.mockResolvedValue({
      on: (event: string, handler: (...args: unknown[]) => void) => handlers.set(event, handler),
      disconnect: vi.fn(),
    });
    vi.mocked(api.calls.byOutboundIntent).mockResolvedValue({ status: 'NO_ANSWER' } as never);
    await act(async () => {
      await current!.makeCall('pn1', '+442079460018');
    });
    await act(async () => {
      handlers.get('error')?.(
        Object.assign(new Error('Error sent from gateway in HANGUP'), {
          code: 31005,
          originalError: { code: 31000, message: 'Call ended' },
        }),
      );
    });
    expect(current!.active).toBe(false);
    expect(current!.registered).toBe(true);
    expect(current!.reconnecting).toBe(false);
    expect(current!.callNotice).toContain('No answer');
    expect(current!.error).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(device.destroy).not.toHaveBeenCalled();
    expect(api.voice.token).toHaveBeenCalledTimes(1);
  });

  it('tells the caller a 603 came from screening, not from a busy line', async () => {
    render(<Harness onChange={(voice) => (current = voice)} />);
    await act(async () => {
      await current!.init();
    });
    const device = voiceSdkMock.instances[0]!;
    const handlers = new Map<string, (...args: unknown[]) => void>();
    device.connect.mockResolvedValue({
      on: (event: string, handler: (...args: unknown[]) => void) => handlers.set(event, handler),
      disconnect: vi.fn(),
    });
    vi.mocked(api.calls.byOutboundIntent).mockResolvedValue({
      status: 'BUSY',
      sipResponseCode: 603,
      answeredAt: null,
    } as never);
    await act(async () => {
      await current!.makeCall('pn1', '+13035550123');
    });
    await act(async () => {
      handlers.get('disconnect')?.();
    });
    expect(current!.callNotice).toContain('screener');
    expect(current!.callNotice).toContain('603');
    expect(current!.error).toBeNull();
  });

  it('says nothing about a decline when the call was actually answered', async () => {
    render(<Harness onChange={(voice) => (current = voice)} />);
    await act(async () => {
      await current!.init();
    });
    const device = voiceSdkMock.instances[0]!;
    const handlers = new Map<string, (...args: unknown[]) => void>();
    device.connect.mockResolvedValue({
      on: (event: string, handler: (...args: unknown[]) => void) => handlers.set(event, handler),
      disconnect: vi.fn(),
    });
    // A late "busy" callback for a call that was bridged must not be reported.
    vi.mocked(api.calls.byOutboundIntent).mockResolvedValue({
      status: 'BUSY',
      sipResponseCode: 603,
      answeredAt: '2026-12-05T19:00:01.000Z',
    } as never);
    await act(async () => {
      await current!.makeCall('pn1', '+13035550123');
    });
    await act(async () => {
      handlers.get('disconnect')?.();
    });
    expect(current!.callNotice).toBeNull();
  });

  it('shows the original destination error without blaming TwiML configuration', async () => {
    render(<Harness onChange={(voice) => (current = voice)} />);
    await act(async () => {
      await current!.init();
    });
    const device = voiceSdkMock.instances[0]!;
    act(() =>
      device.emit('error', {
        code: 31000,
        originalError: { code: 13224, message: 'invalid phone number' },
      }),
    );
    expect(current!.error).toContain('13224');
    expect(current!.error).not.toContain('TwiML');
    expect(current!.registered).toBe(true);
    act(() => device.emit('error', { code: 31000, message: 'A call ended unexpectedly' }));
    expect(current!.error).toContain('A call ended unexpectedly');
    expect(current!.error).not.toContain('setup');
  });

  it('closes a pending call when transportClose changes SDK status without disconnect', async () => {
    render(<Harness onChange={(voice) => (current = voice)} />);
    await act(async () => {
      await current!.init();
    });
    const device = voiceSdkMock.instances[0]!;
    const handlers = new Map<string, (...args: unknown[]) => void>();
    let status = 'pending';
    device.connect.mockResolvedValue({
      on: (event: string, handler: (...args: unknown[]) => void) => handlers.set(event, handler),
      status: () => status,
    });
    await act(async () => {
      await current!.makeCall('pn1', '+442079460018');
    });
    await act(async () => {
      handlers.get('transportClose')?.();
      status = 'closed';
      device.emit('error', { code: 31005 });
      await vi.advanceTimersByTimeAsync(8_000);
    });
    expect(current!.active).toBe(false);
    expect(current!.registered).toBe(true);
    expect(device.destroy).toHaveBeenCalledOnce();
  });

  it('ignores a late previous-call outcome after starting another call', async () => {
    render(<Harness onChange={(voice) => (current = voice)} />);
    await act(async () => {
      await current!.init();
    });
    const device = voiceSdkMock.instances[0]!;
    const handlers = new Map<string, (...args: unknown[]) => void>();
    device.connect.mockResolvedValue({
      on: (event: string, handler: (...args: unknown[]) => void) => handlers.set(event, handler),
    });
    let resolveOutcome!: (value: never) => void;
    vi.mocked(api.calls.byOutboundIntent).mockReturnValue(
      new Promise((resolve) => {
        resolveOutcome = resolve;
      }),
    );
    await act(async () => {
      await current!.makeCall('pn1', '+442079460018');
    });
    act(() => handlers.get('disconnect')?.());
    await act(async () => {
      await current!.makeCall('pn1', '+441614960123');
    });
    await act(async () => {
      resolveOutcome({ status: 'NO_ANSWER' } as never);
    });
    expect(current!.active).toBe(true);
    expect(current!.callNotice).toBeNull();
  });

  it('shares one Device and one token request between concurrent inits', async () => {
    // The app shell and a page both ask for the voice device on load.
    let resolveToken!: (value: Awaited<ReturnType<typeof api.voice.token>>) => void;
    vi.mocked(api.voice.token).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveToken = resolve;
      }),
    );
    render(<Harness onChange={(voice) => (current = voice)} />);
    let shellInit!: Promise<unknown>;
    let pageInit!: Promise<unknown>;
    act(() => {
      shellInit = current!.init();
      pageInit = current!.init();
    });
    await act(async () => {
      resolveToken({
        token: 'voice.jwt',
        identity: 'user_u1',
        expiresAt: new Date(Date.now() + 3600000).toISOString(),
      });
      await Promise.all([shellInit, pageInit]);
    });
    expect(api.voice.token).toHaveBeenCalledTimes(1);
    expect(api.voice.token).toHaveBeenCalledWith();
    expect(voiceSdkMock.instances).toHaveLength(1);
    expect(current!.identity).toBe('user_u1');
    expect(current!.registered).toBe(true);
  });

  it('prepares an outbound intent before connecting the Twilio device', async () => {
    render(<Harness onChange={(voice) => (current = voice)} />);

    await act(async () => {
      await current!.init();
      await Promise.resolve();
    });

    const device = voiceSdkMock.instances[0];
    expect(device).toBeDefined();
    if (!device) throw new Error('Mock Twilio Device was not created');
    const call = { on: vi.fn(), isMuted: vi.fn().mockReturnValue(false) };
    device.connect.mockReturnValue(call);
    const onPrepared = vi.fn();

    await act(async () => {
      await current!.makeCall('pn1', '+1 555-111-1111', { recordCall: false, onPrepared });
      await Promise.resolve();
    });

    expect(api.voice.prepareOutbound).toHaveBeenCalledWith('pn1', '+1 555-111-1111', false);
    expect(onPrepared).toHaveBeenCalledWith(
      expect.objectContaining({ outboundIntentId: 'intent1', selectedNumberId: 'pn1' }),
    );
    expect(device.connect).toHaveBeenCalledWith({
      params: {
        selectedNumberId: 'pn1',
        destinationNumber: '+15551111111',
        outboundIntentId: 'intent1',
      },
      audioConstraints: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
      rtcConstraints: {
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      },
    });
    expect(mediaMock.getUserMedia).not.toHaveBeenCalled();
  });

  it('rings back while an outgoing call is not yet answered', async () => {
    render(<Harness onChange={(voice) => (current = voice)} />);
    await act(async () => {
      await current!.init();
    });
    const device = voiceSdkMock.instances[0]!;
    const handlers = new Map<string, (...args: unknown[]) => void>();
    device.connect.mockReturnValue({ on: vi.fn((event, handler) => handlers.set(event, handler)) });

    await act(async () => {
      await current!.makeCall('pn1', '+15304419961');
    });

    // Twilio keeps the browser's leg unanswered until the callee picks up, so
    // without this the caller hears silence for the whole ring.
    expect(ringbackMock.start).toHaveBeenCalledTimes(1);

    act(() => handlers.get('accept')?.());
    expect(current!.connectionState).toBe('open');
    expect(ringbackMock.stop).toHaveBeenCalled();

    act(() => handlers.get('disconnect')?.());
    ringbackMock.start.mockClear();
    await act(async () => {
      await current!.makeCall('pn1', '+15304419961');
    });
    // The next call rings back too.
    expect(ringbackMock.start).toHaveBeenCalledTimes(1);
    act(() => handlers.get('disconnect')?.());
    expect(ringbackMock.stop).toHaveBeenCalled();
  });

  it('connects anyway when the previous call is still closing on the device', async () => {
    render(<Harness onChange={(voice) => (current = voice)} />);
    await act(async () => {
      await current!.init();
    });
    const device = voiceSdkMock.instances[0]!;
    const call = { on: vi.fn() };
    // "Hang up & next" reaches connect before the SDK has let go of the last
    // call; the SDK then refuses with "A Call is already active".
    device.connect
      .mockImplementationOnce(() => {
        throw new Error('A Call is already active');
      })
      .mockReturnValue(call);

    await act(async () => {
      await current!.makeCall('pn1', '+15304419961');
    });

    expect(device.connect).toHaveBeenCalledTimes(2);
    expect(current!.active).toBe(true);
    expect(current!.error).toBeNull();
  });

  it('cleans up 31603, stays registered, and ignores the declined call after a new call starts', async () => {
    render(<Harness onChange={(voice) => (current = voice)} />);
    await act(async () => {
      await current!.init();
    });
    const device = voiceSdkMock.instances[0]!;
    const handlers = new Map<string, (...args: unknown[]) => void>();
    const call = {
      on: vi.fn((event, handler) => handlers.set(event, handler)),
      disconnect: vi.fn(),
    };
    device.connect.mockReturnValue(call);
    await act(async () => {
      await current!.makeCall('pn1', '+15304419961');
    });
    act(() => handlers.get('error')?.(Object.assign(new Error('Decline'), { code: 31603 })));
    expect(current!.active).toBe(false);
    expect(current!.error).toBeNull();
    expect(current!.callNotice).toContain('declined');
    expect(current!.registered).toBe(true);
    expect(device.audio.unsetInputDevice).toHaveBeenCalled();
    expect(call.disconnect).toHaveBeenCalled();
    const next = { on: vi.fn(), sendDigits: vi.fn() };
    device.connect.mockReturnValue(next);
    await act(async () => {
      await current!.makeCall('pn1', '+15304419961');
    });
    device.audio.unsetInputDevice.mockClear();
    act(() => {
      handlers.get('disconnect')?.();
      handlers.get('error')?.(Object.assign(new Error('Late decline'), { code: 31603 }));
      current!.sendDigits('5');
    });
    expect(current!.active).toBe(true);
    expect(current!.error).toBeNull();
    expect(current!.callNotice).toBeNull();
    expect(next.sendDigits).toHaveBeenCalledWith('5');
    expect(device.audio.unsetInputDevice).not.toHaveBeenCalled();
    expect(device.register).toHaveBeenCalledTimes(1);
  });

  it('releases selected audio when connect rejects with a nested 31603 error', async () => {
    render(<Harness onChange={(voice) => (current = voice)} />);
    await act(async () => {
      await current!.init();
    });
    const device = voiceSdkMock.instances[0]!;
    device.connect.mockRejectedValue({ code: 31005, twilioError: { code: 31603 } });
    await act(async () => {
      await current!.makeCall('pn1', '+15304419961');
    });
    expect(current!.error).toBeNull();
    expect(current!.callNotice).toContain('31603');
    expect(current!.registered).toBe(true);
    expect(device.audio.unsetInputDevice).toHaveBeenCalled();
  });

  it('reports Twilio media failures from outbound connect without a duplicate mic preflight', async () => {
    render(<Harness onChange={(voice) => (current = voice)} />);

    await act(async () => {
      await current!.init();
      await Promise.resolve();
    });

    const device = voiceSdkMock.instances[0];
    expect(device).toBeDefined();
    if (!device) throw new Error('Mock Twilio Device was not created');
    device.connect.mockRejectedValue(
      Object.assign(new Error('getting the media failed'), { code: 31402 }),
    );

    await act(async () => {
      await current!.makeCall('pn1', '+1 555-111-1111');
      await Promise.resolve();
    });

    expect(api.voice.prepareOutbound).toHaveBeenCalledWith('pn1', '+1 555-111-1111', undefined);
    expect(device.connect).toHaveBeenCalledWith({
      params: {
        selectedNumberId: 'pn1',
        destinationNumber: '+15551111111',
        outboundIntentId: 'intent1',
      },
      audioConstraints: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
      rtcConstraints: {
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      },
    });
    expect(mediaMock.getUserMedia).not.toHaveBeenCalled();
    expect(current!.error).toContain('31402');
  });

  it('accepts an inbound call with default microphone constraints', async () => {
    render(<Harness onChange={(voice) => (current = voice)} />);

    await act(async () => {
      await current!.init();
      await Promise.resolve();
    });

    const device = voiceSdkMock.instances[0];
    expect(device).toBeDefined();
    if (!device) throw new Error('Mock Twilio Device was not created');
    const call = {
      on: vi.fn(),
      isMuted: vi.fn().mockReturnValue(false),
      accept: vi.fn(),
      parameters: { From: '+15552223333' },
      customParameters: new Map([['calledNumber', '+16672206726']]),
    };

    act(() => {
      device.emit('incoming', call);
    });
    expect(current!.incoming).toMatchObject({ from: '+15552223333', calledNumber: '+16672206726' });

    await act(async () => {
      await current!.accept();
    });

    expect(call.accept).toHaveBeenCalledWith({
      audioConstraints: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
      rtcConstraints: {
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      },
    });
    expect(current!.incoming).toBeNull();
  });

  describe('recording answered incoming calls', () => {
    const PARENT_SID = 'CA' + 'a'.repeat(32);

    async function answer(customParameters: Array<[string, string]>) {
      render(<Harness onChange={(voice) => (current = voice)} />);
      await act(async () => {
        await current!.init();
        await Promise.resolve();
      });
      const device = voiceSdkMock.instances[0]!;
      const handlers = new Map<string, () => void>();
      const call = {
        on: vi.fn((event: string, handler: () => void) => handlers.set(event, handler)),
        isMuted: vi.fn().mockReturnValue(false),
        accept: vi.fn(),
        parameters: { From: '+15552223333', CallSid: 'CA' + 'b'.repeat(32) },
        customParameters: new Map(customParameters),
      };
      act(() => device.emit('incoming', call));
      await act(async () => {
        await current!.accept();
      });
      return { call, handlers };
    }

    beforeEach(() => {
      browserRecordingMock.record.mockReset();
      browserRecordingMock.record.mockReturnValue(true);
      vi.mocked(api.recordings.startTwilioBackup).mockClear();
    });

    it('records the call in the browser under the inbound call, before accepting it', async () => {
      const { call } = await answer([
        ['parentCallSid', PARENT_SID],
        ['recordCall', 'true'],
      ]);

      expect(browserRecordingMock.record).toHaveBeenCalledWith(call, {
        direction: 'inbound',
        counterpart: '+15552223333',
        callSid: PARENT_SID,
      });
      expect(browserRecordingMock.record.mock.invocationCallOrder[0]).toBeLessThan(
        call.accept.mock.invocationCallOrder[0]!,
      );
      expect(api.recordings.startTwilioBackup).not.toHaveBeenCalled();
    });

    it('does not record when the number has recording off', async () => {
      await answer([
        ['parentCallSid', PARENT_SID],
        ['recordCall', 'false'],
      ]);
      expect(browserRecordingMock.record).not.toHaveBeenCalled();
    });

    it('has Twilio record the call when this browser cannot', async () => {
      browserRecordingMock.record.mockReturnValue(false);
      const { handlers } = await answer([['parentCallSid', PARENT_SID]]);

      expect(api.recordings.startTwilioBackup).not.toHaveBeenCalled();
      act(() => handlers.get('accept')?.());
      expect(api.recordings.startTwilioBackup).toHaveBeenCalledWith(PARENT_SID);
    });
  });

  // The phone's call-mode capture applies gain; the browser's own is off there.
  describe('on an Android phone', () => {
    function androidInputs(...labels: string[]) {
      const devices = ['default', ...labels].map((label, i) => ({
        kind: 'audioinput',
        label: label === 'default' ? '' : label,
        deviceId: label === 'default' ? 'default' : `id-${i}`,
        groupId: '',
      }));
      Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: {
          getUserMedia: mediaMock.getUserMedia,
          enumerateDevices: vi.fn().mockResolvedValue(devices),
        },
      });
    }

    async function initDevice() {
      render(<Harness onChange={(voice) => (current = voice)} />);
      await act(async () => {
        await current!.init();
        await Promise.resolve();
      });
      const device = voiceSdkMock.instances[0];
      if (!device) throw new Error('Mock Twilio Device was not created');
      return device;
    }

    it('plays outbound call audio through the earpiece instead of the loudspeaker', async () => {
      androidInputs('Speakerphone', 'Headset earpiece');
      const device = await initDevice();
      device.connect.mockReturnValue({ on: vi.fn(), isMuted: vi.fn().mockReturnValue(false) });

      await act(async () => {
        await current!.makeCall('pn1', '+1 555-111-1111');
      });

      expect(device.audio.setInputDevice).toHaveBeenCalledWith('id-2');
      expect(device.audio.setAudioConstraints).toHaveBeenLastCalledWith({
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: false,
      });
      const constraintOrder = device.audio.setAudioConstraints.mock.invocationCallOrder.at(-1)!;
      expect(constraintOrder).toBeLessThan(
        device.audio.setInputDevice.mock.invocationCallOrder[0]!,
      );
      expect(device.connect).toHaveBeenCalledWith(
        expect.objectContaining({
          audioConstraints: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: false,
          },
          rtcConstraints: {
            audio: {
              echoCancellation: true,
              noiseSuppression: true,
              autoGainControl: false,
            },
          },
        }),
      );
    });

    it('sends the Android microphone to the call without the limiter in between', async () => {
      androidInputs('Speakerphone', 'Headset earpiece');
      const device = await initDevice();
      const limiter = device.audio.addProcessor.mock.calls[0]![0] as SendLimiter;
      limiter.enabled = true;
      let limiterAtCapture: boolean | undefined;
      // The SDK captures the microphone, and runs the processor, on setInputDevice.
      device.audio.setInputDevice.mockImplementation(async () => {
        limiterAtCapture = limiter.enabled;
      });
      device.connect.mockReturnValue({ on: vi.fn(), isMuted: vi.fn().mockReturnValue(false) });

      await act(async () => {
        await current!.makeCall('pn1', '+1 555-111-1111');
      });

      expect(limiterAtCapture).toBe(false);
    });

    it('uses the chosen route for outgoing and incoming calls and remembers it', async () => {
      androidInputs('Speakerphone', 'Headset earpiece');
      const device = await initDevice();
      device.connect.mockReturnValue({ on: vi.fn(), isMuted: vi.fn().mockReturnValue(false) });
      await act(async () => {
        await current!.selectMicrophone('id-1');
      });
      expect(current!.selectedMicrophoneId).toBe('id-1');
      expect(window.localStorage.getItem('pstn-twilio.microphone')).toBe('id-1');
      await act(async () => {
        await current!.makeCall('pn1', '+15551111111');
      });
      expect(device.audio.setInputDevice).toHaveBeenCalledWith('id-1');
      expect(device.connect).toHaveBeenCalledWith(
        expect.objectContaining({
          audioConstraints: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: false,
          },
        }),
      );
      act(() => current!.hangup());
      const call = { on: vi.fn(), accept: vi.fn() };
      act(() => device.emit('incoming', call));
      await act(async () => {
        await current!.accept();
      });
      expect(device.audio.setInputDevice).toHaveBeenCalledWith('id-1');
      expect(call.accept).toHaveBeenCalledWith(
        expect.objectContaining({
          audioConstraints: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: false,
          },
        }),
      );
    });

    it('switches an active call, retains the old selection on failure, and releases capture on hangup', async () => {
      androidInputs('Speakerphone', 'Headset earpiece');
      const device = await initDevice();
      device.connect.mockReturnValue({ on: vi.fn(), isMuted: vi.fn().mockReturnValue(false) });
      await act(async () => {
        await current!.makeCall('pn1', '+15551111111');
      });
      await act(async () => {
        await current!.selectMicrophone('id-1');
      });
      expect(device.audio.setInputDevice).toHaveBeenCalledWith('id-1');
      device.audio.setInputDevice.mockRejectedValueOnce(new Error('Microphone is busy'));
      await act(async () => {
        await current!.selectMicrophone('id-2');
      });
      expect(current!.selectedMicrophoneId).toBe('id-1');
      expect(current!.microphoneError).toBe('Microphone is busy');
      act(() => current!.hangup());
      expect(device.audio.unsetInputDevice).toHaveBeenCalled();
    });

    it('uses setInputDevice for Automatic with a headset during a live call', async () => {
      androidInputs('Speakerphone', 'Headset earpiece', 'Bluetooth headset');
      const device = await initDevice();
      device.connect.mockReturnValue({ on: vi.fn() });
      await act(async () => {
        await current!.makeCall('pn1', '+15304419961');
        await current!.selectMicrophone('id-1');
        await current!.selectMicrophone('');
      });
      expect(current!.microphoneError).toBeNull();
      expect(device.audio.setInputDevice).toHaveBeenLastCalledWith('default');
      expect(device.audio.unsetInputDevice).not.toHaveBeenCalled();
    });

    it('does not silently substitute a missing microphone', async () => {
      androidInputs('Speakerphone', 'Headset earpiece');
      const device = await initDevice();
      await act(async () => {
        await current!.selectMicrophone('id-1');
      });
      androidInputs('Headset earpiece');
      // The remaining device gets a different id in a real device-change event.
      Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: {
          getUserMedia: mediaMock.getUserMedia,
          enumerateDevices: vi.fn().mockResolvedValue([]),
        },
      });
      await act(async () => {
        await current!.makeCall('pn1', '+15551111111');
      });
      expect(device.connect).not.toHaveBeenCalled();
      expect(current!.error).toContain('selected microphone is unavailable');
    });

    it('answers inbound calls on the earpiece too', async () => {
      androidInputs('Speakerphone', 'Headset earpiece');
      const device = await initDevice();
      const call = { on: vi.fn(), isMuted: vi.fn().mockReturnValue(false), accept: vi.fn() };
      act(() => device.emit('incoming', call));

      await act(async () => {
        await current!.accept();
      });

      expect(device.audio.setInputDevice).toHaveBeenCalledWith('id-2');
      expect(call.accept).toHaveBeenCalledWith(
        expect.objectContaining({
          rtcConstraints: {
            audio: {
              echoCancellation: true,
              noiseSuppression: true,
              autoGainControl: false,
            },
          },
        }),
      );
    });

    it('leaves a connected headset in charge of call audio', async () => {
      androidInputs('Speakerphone', 'Headset earpiece', 'Bluetooth headset');
      const device = await initDevice();
      device.connect.mockReturnValue({ on: vi.fn(), isMuted: vi.fn().mockReturnValue(false) });

      await act(async () => {
        await current!.makeCall('pn1', '+1 555-111-1111');
      });

      const { rtcConstraints } = device.connect.mock.calls[0]![0] as {
        rtcConstraints: { audio: MediaTrackConstraints };
      };
      expect(rtcConstraints.audio).not.toHaveProperty('deviceId');
    });

    it('does not answer a call the caller abandoned while choosing the earpiece', async () => {
      androidInputs('Speakerphone', 'Headset earpiece');
      const device = await initDevice();
      const handlers = new Map<string, () => void>();
      const call = {
        on: vi.fn((event: string, handler: () => void) => handlers.set(event, handler)),
        isMuted: vi.fn().mockReturnValue(false),
        accept: vi.fn(),
      };
      act(() => device.emit('incoming', call));

      await act(async () => {
        const accepting = current!.accept();
        handlers.get('cancel')?.();
        await accepting;
      });

      expect(call.accept).not.toHaveBeenCalled();
      expect(device.audio.unsetInputDevice).toHaveBeenCalled();
    });
  });

  it('sends DTMF digits on the active Twilio call', async () => {
    render(<Harness onChange={(voice) => (current = voice)} />);

    await act(async () => {
      await current!.init();
      await Promise.resolve();
    });

    const device = voiceSdkMock.instances[0];
    expect(device).toBeDefined();
    if (!device) throw new Error('Mock Twilio Device was not created');
    const call = {
      on: vi.fn(),
      isMuted: vi.fn().mockReturnValue(false),
      sendDigits: vi.fn(),
    };
    device.connect.mockReturnValue(call);

    await act(async () => {
      await current!.makeCall('pn1', '+1 555-111-1111');
      current!.sendDigits('5');
    });

    expect(call.sendDigits).toHaveBeenCalledWith('5');
    expect(current!.error).toBeNull();

    act(() => current!.sendDigits('+'));

    expect(call.sendDigits).not.toHaveBeenCalledWith('+');
    expect(current!.error).toContain('DTMF digits');
  });

  it('keeps the send limiter for microphones other than Android phones', async () => {
    render(<Harness onChange={(voice) => (current = voice)} />);
    await act(async () => {
      await current!.init();
      await Promise.resolve();
    });
    const device = voiceSdkMock.instances[0]!;
    const limiter = device.audio.addProcessor.mock.calls[0]![0] as SendLimiter;
    limiter.enabled = false;
    device.connect.mockReturnValue({ on: vi.fn(), isMuted: vi.fn().mockReturnValue(false) });

    await act(async () => {
      await current!.makeCall('pn1', '+1 555-111-1111');
    });

    expect(limiter.enabled).toBe(true);
  });

  it('tracks live call quality samples and warnings until the call ends', async () => {
    render(<Harness onChange={(voice) => (current = voice)} />);

    await act(async () => {
      await current!.init();
      await Promise.resolve();
    });

    const device = voiceSdkMock.instances[0];
    if (!device) throw new Error('Mock Twilio Device was not created');
    device.edge = 'frankfurt';
    const handlers = new Map<string, (...args: unknown[]) => void>();
    const call = {
      on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
        handlers.set(event, handler);
      }),
      isMuted: vi.fn().mockReturnValue(false),
    };
    device.connect.mockReturnValue(call);

    await act(async () => {
      await current!.makeCall('pn1', '+1 555-111-1111');
    });

    act(() => {
      handlers.get('sample')?.({
        rtt: 412,
        jitter: 18.4,
        packetsLostFraction: 2.5,
        mos: 3.4,
        codecName: 'opus',
      });
      handlers.get('warning')?.('high-rtt', null);
      handlers.get('warning')?.('high-packet-loss', null);
      handlers.get('warning')?.('high-rtt', null);
    });

    expect(current!.callQuality).toEqual({
      rttMs: 412,
      jitterMs: 18.4,
      packetLossPct: 2.5,
      mos: 3.4,
      codec: 'opus',
      edge: 'frankfurt',
      micLevel: null,
      remoteLevel: null,
    });
    expect(current!.qualityWarnings).toEqual(['high-rtt', 'high-packet-loss']);

    act(() => handlers.get('warning-cleared')?.('high-rtt'));
    expect(current!.qualityWarnings).toEqual(['high-packet-loss']);

    act(() => handlers.get('disconnect')?.());
    expect(current!.callQuality).toBeNull();
    expect(current!.qualityWarnings).toEqual([]);
  });

  it('keeps an audio report of the finished call and files it under the call', async () => {
    render(<Harness onChange={(voice) => (current = voice)} />);
    await act(async () => {
      await current!.init();
      await Promise.resolve();
    });
    const device = voiceSdkMock.instances[0];
    if (!device) throw new Error('Mock Twilio Device was not created');
    const handlers = new Map<string, (...args: unknown[]) => void>();
    const call = {
      on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
        handlers.set(event, handler);
      }),
      isMuted: vi.fn().mockReturnValue(false),
      parameters: { CallSid: 'CA0123456789abcdef0123456789abcdef' },
    };
    device.connect.mockReturnValue(call);
    vi.mocked(api.calls.reportAudio).mockClear();

    await act(async () => {
      await current!.makeCall('pn1', '+1 555-111-1111');
    });
    // Six seconds: the microphone carries speech throughout, the far end only for two.
    act(() => {
      for (let second = 0; second < 6; second++) {
        handlers.get('sample')?.({
          rtt: 40,
          jitter: 4,
          mos: 4.3,
          codecName: 'opus',
          audioInputLevel: 3277, // 10 % of full scale
          audioOutputLevel: second < 2 ? 6553 : 0,
          totals: { packetsReceived: 300 * (second + 1), packetsLost: 3, packetsLostFraction: 0.2 },
        });
      }
      handlers.get('warning')?.('constant-audio-output-level', null);
    });
    expect(current!.callQuality?.micLevel).toBeCloseTo(0.1, 3);
    expect(current!.lastCallAudio).toBeNull();

    await act(async () => {
      handlers.get('disconnect')?.();
      await Promise.resolve();
    });

    expect(current!.lastCallAudio).toMatchObject({
      seconds: 6,
      micActiveSeconds: 6,
      remoteActiveSeconds: 2,
      micLevel: 0.1,
      mosAverage: 4.3,
      packetLossPct: 0.2,
      packetsReceived: 1800,
      codec: 'opus',
      warnings: ['constant-audio-output-level'],
    });
    expect(api.calls.reportAudio).toHaveBeenCalledTimes(1);
    expect(api.calls.reportAudio).toHaveBeenCalledWith({
      callSid: 'CA0123456789abcdef0123456789abcdef',
      parentCallSid: undefined,
      audio: current!.lastCallAudio,
    });
  });

  it('handles Twilio 31401 user media denied error and marks micPermission as denied', async () => {
    render(<Harness onChange={(voice) => (current = voice)} />);

    await act(async () => {
      await current!.init();
      await Promise.resolve();
    });

    const device = voiceSdkMock.instances[0];
    expect(device).toBeDefined();
    if (!device) throw new Error('Mock Twilio Device was not created');
    device.connect.mockRejectedValue(
      Object.assign(new Error('The browser or end-user denied permissions to user media.'), {
        code: 31401,
      }),
    );

    await act(async () => {
      await current!.makeCall('pn1', '+1 555-111-1111');
      await Promise.resolve();
    });

    expect(current!.error).toContain('31401');
    expect(current!.error).toContain('Microphone permission was denied');
    expect(current!.micPermission).toBe('denied');

    // Subsequent makeCall should be guarded immediately without creating another outbound intent
    vi.mocked(api.voice.prepareOutbound).mockClear();
    await act(async () => {
      await current!.makeCall('pn1', '+1 555-111-1111');
      await Promise.resolve();
    });
    expect(api.voice.prepareOutbound).not.toHaveBeenCalled();
    expect(current!.error).toContain('31401');
  });

  it('requests microphone permission successfully via requestMicPermission', async () => {
    render(<Harness onChange={(voice) => (current = voice)} />);

    await act(async () => {
      const granted = await current!.requestMicPermission();
      expect(granted).toBe(true);
    });

    expect(mediaMock.getUserMedia).toHaveBeenCalled();
    expect(mediaMock.stopTrack).toHaveBeenCalled();
    expect(current!.micPermission).toBe('granted');
  });

  it('marks micPermission as denied when requestMicPermission fails', async () => {
    mediaMock.getUserMedia.mockRejectedValueOnce(
      Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' }),
    );
    render(<Harness onChange={(voice) => (current = voice)} />);

    await act(async () => {
      const granted = await current!.requestMicPermission();
      expect(granted).toBe(false);
    });

    expect(current!.micPermission).toBe('denied');
    expect(current!.error).toContain('31401');
  });

  it('shows reconnecting and swaps in a fresh device when signaling stalls after returning to the tab', async () => {
    render(<Harness onChange={(voice) => (current = voice)} />);

    await act(async () => {
      await current!.init();
      await Promise.resolve();
    });

    const device = voiceSdkMock.instances[0];
    if (!device) throw new Error('Mock Twilio Device was not created');
    expect(current!.reconnecting).toBe(false);

    act(() => {
      device.state = 'registering';
      device.emit('registering');
    });
    expect(current!.registered).toBe(false);
    expect(current!.reconnecting).toBe(true);

    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(3_999);
    });
    expect(voiceSdkMock.instances).toHaveLength(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });

    expect(device.destroy).toHaveBeenCalledTimes(1);
    expect(voiceSdkMock.instances).toHaveLength(2);
    expect(voiceSdkMock.instances[1]!.register).toHaveBeenCalledTimes(1);
    expect(current!.registered).toBe(true);
    expect(current!.reconnecting).toBe(false);
  });

  it('leaves a device alone when the SDK recovers within the resume grace period', async () => {
    render(<Harness onChange={(voice) => (current = voice)} />);

    await act(async () => {
      await current!.init();
      await Promise.resolve();
    });

    const device = voiceSdkMock.instances[0];
    if (!device) throw new Error('Mock Twilio Device was not created');

    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      device.emit('registering');
      await vi.advanceTimersByTimeAsync(1_500);
      device.emit('registered');
      await vi.advanceTimersByTimeAsync(5_000);
    });

    expect(device.destroy).not.toHaveBeenCalled();
    expect(voiceSdkMock.instances).toHaveLength(1);
    expect(current!.registered).toBe(true);
  });

  it('retries device creation after a failed token request, immediately once the network is back', async () => {
    vi.mocked(api.voice.token).mockRejectedValueOnce(new TypeError('Failed to fetch'));
    render(<Harness onChange={(voice) => (current = voice)} />);

    await act(async () => {
      await current!.init();
    });
    expect(voiceSdkMock.instances).toHaveLength(0);
    expect(current!.error).toContain('Failed to fetch');

    await act(async () => {
      window.dispatchEvent(new Event('online'));
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(api.voice.token).toHaveBeenCalledTimes(2);
    expect(voiceSdkMock.instances).toHaveLength(1);
    expect(current!.registered).toBe(true);
  });
});

describe('callOutcomeNotice', () => {
  function call(patch: Partial<CallDto>): CallDto {
    return {
      id: 'c1',
      phoneNumberId: 'pn1',
      twilioCallSid: 'CA1',
      direction: 'OUTBOUND',
      from: '+15552222222',
      to: '+15551111111',
      selectedCallerId: '+15552222222',
      destination: '+15551111111',
      status: 'BUSY',
      durationSeconds: 0,
      startedAt: '2026-12-05T19:00:00.000Z',
      answeredAt: null,
      endedAt: '2026-12-05T19:00:02.000Z',
      sipResponseCode: null,
      errorCode: null,
      recordings: [],
      ...patch,
    };
  }

  it('never calls a call that was answered busy or declined', () => {
    expect(
      callOutcomeNotice(call({ status: 'BUSY', answeredAt: '2026-12-05T19:00:01.000Z' })),
    ).toBeNull();
    expect(callOutcomeNotice(call({ status: 'IN_PROGRESS' }))).toBeNull();
    expect(callOutcomeNotice(call({ status: 'COMPLETED', answeredAt: null }))).toBeNull();
    expect(callOutcomeNotice(null)).toBeNull();
  });

  it('explains a 603 as screening before the call connected, not a busy line', () => {
    const notice = callOutcomeNotice(call({ status: 'BUSY', sipResponseCode: 603 }));
    expect(notice).toContain('before it connected');
    expect(notice).toContain('screener');
    expect(notice).not.toBe(
      'The destination is busy or declined the call. You can place another call.',
    );
  });

  it('treats 600 and 604 the same way', () => {
    expect(callOutcomeNotice(call({ status: 'BUSY', sipResponseCode: 600 }))).toContain('SIP 600');
    expect(callOutcomeNotice(call({ status: 'BUSY', sipResponseCode: 604 }))).toContain('SIP 604');
  });

  it('reports a genuinely busy line as busy', () => {
    expect(callOutcomeNotice(call({ status: 'BUSY', sipResponseCode: 486 }))).toContain(
      'busy (SIP 486)',
    );
    expect(callOutcomeNotice(call({ status: 'BUSY', sipResponseCode: 480 }))).toContain('SIP 480');
  });

  it('names an invalid destination instead of blaming the carrier', () => {
    const notice = callOutcomeNotice(
      call({ status: 'FAILED', errorCode: '13224', sipResponseCode: 404 }),
    );
    expect(notice).toContain('13224');
    expect(notice).toContain('not valid');
  });

  it('keeps the plain message when the decline reason is unknown', () => {
    expect(callOutcomeNotice(call({ status: 'BUSY' }))).toBe(
      'The destination is busy or declined the call. You can place another call.',
    );
    expect(callOutcomeNotice(call({ status: 'NO_ANSWER' }))).toContain('No answer');
    expect(callOutcomeNotice(call({ status: 'CANCELED' }))).toContain('canceled');
  });
});
