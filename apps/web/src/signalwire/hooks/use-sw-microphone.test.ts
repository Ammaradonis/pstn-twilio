import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  SW_MICROPHONE_STORAGE_KEY,
  refreshSwMicrophones,
  swMicrophoneForCall,
  useSwMicrophoneStore,
} from './use-sw-microphone';

function stubDevices(ids: string[]) {
  Object.defineProperty(navigator, 'mediaDevices', {
    value: {
      enumerateDevices: vi.fn(async () =>
        ids.map((deviceId) => ({ kind: 'audioinput', deviceId, label: `Mic ${deviceId}` })),
      ),
    },
    configurable: true,
  });
}

describe('SignalWire microphone choice', () => {
  beforeEach(() => {
    window.localStorage.clear();
    useSwMicrophoneStore.setState({ inputs: [], listed: false, selectedId: '', error: null });
  });
  afterEach(() => {
    Object.defineProperty(navigator, 'mediaDevices', { value: undefined, configurable: true });
  });

  it('leaves the microphone to the browser by default', async () => {
    stubDevices(['a', 'b']);
    await refreshSwMicrophones();
    expect(swMicrophoneForCall()).toBeNull();
  });

  it('asks for the chosen microphone while the browser lists it', async () => {
    stubDevices(['a', 'b']);
    await refreshSwMicrophones();
    useSwMicrophoneStore.setState({ selectedId: 'b' });
    expect(swMicrophoneForCall()).toBe('b');
  });

  it('falls back to the browser choice when the chosen microphone is gone', async () => {
    window.localStorage.setItem(SW_MICROPHONE_STORAGE_KEY, 'unplugged');
    useSwMicrophoneStore.setState({ selectedId: 'unplugged' });
    // Not listed yet: never ask for a device that may not exist.
    expect(swMicrophoneForCall()).toBeNull();
    stubDevices(['a']);
    await refreshSwMicrophones();
    expect(swMicrophoneForCall()).toBeNull();
  });

  it('says so when the list cannot be read', async () => {
    Object.defineProperty(navigator, 'mediaDevices', {
      value: { enumerateDevices: vi.fn(async () => Promise.reject(new Error('nope'))) },
      configurable: true,
    });
    await refreshSwMicrophones();
    expect(useSwMicrophoneStore.getState().error).toMatch(/Could not list microphones/);
    expect(swMicrophoneForCall()).toBeNull();
  });
});
