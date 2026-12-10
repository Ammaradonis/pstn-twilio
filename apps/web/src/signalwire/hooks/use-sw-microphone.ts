import { useEffect } from 'react';
import { create } from 'zustand';

import type { MicrophoneChoice } from '../../components/microphone-picker';
import { browserSupportsWebRtc, type MicPermissionState } from '../../lib/sip-dial-phone';

/**
 * The SignalWire microphone choice, for the Dial page's Microphone card (the Twilio
 * page's card). It applies to the next call: the call server's SIP stack takes the
 * microphone when the call starts. "Automatic" ('') leaves the choice to the browser.
 */
export const SW_MICROPHONE_STORAGE_KEY = 'pstn-signalwire.microphone';

interface SwMicrophoneState {
  inputs: Array<{ deviceId: string; label: string }>;
  /** Whether the list was read at least once, so a stored choice can be checked. */
  listed: boolean;
  selectedId: string;
  error: string | null;
}

function readChoice(): string {
  try {
    return window.localStorage.getItem(SW_MICROPHONE_STORAGE_KEY) ?? '';
  } catch {
    return '';
  }
}

export const useSwMicrophoneStore = create<SwMicrophoneState>(() => ({
  inputs: [],
  listed: false,
  selectedId: readChoice(),
  error: null,
}));

export async function refreshSwMicrophones(): Promise<void> {
  try {
    const devices = (await navigator.mediaDevices?.enumerateDevices?.()) ?? [];
    useSwMicrophoneStore.setState({
      listed: true,
      error: null,
      inputs: devices
        .filter((device) => device.kind === 'audioinput' && device.deviceId)
        .map((device, i) => ({
          deviceId: device.deviceId,
          label: device.label || `Microphone ${i + 1}`,
        })),
    });
  } catch {
    useSwMicrophoneStore.setState({
      error: 'Could not list microphones. Check browser permissions and try again.',
    });
  }
}

function selectSwMicrophone(deviceId: string): Promise<void> {
  useSwMicrophoneStore.setState({ selectedId: deviceId, error: null });
  try {
    if (deviceId) window.localStorage.setItem(SW_MICROPHONE_STORAGE_KEY, deviceId);
    else window.localStorage.removeItem(SW_MICROPHONE_STORAGE_KEY);
  } catch {
    // Not remembered; the choice still applies until the page reloads.
  }
  return Promise.resolve();
}

/**
 * The microphone the next call asks for, or null for the browser's own choice. A
 * stored choice the browser no longer lists (unplugged, or the list not read yet)
 * falls back to null, because asking for a missing device would fail the call.
 */
export function swMicrophoneForCall(): string | null {
  const { selectedId, inputs, listed } = useSwMicrophoneStore.getState();
  if (!selectedId || !listed) return null;
  return inputs.some((input) => input.deviceId === selectedId) ? selectedId : null;
}

/** The card's view of the choice. The microphone can't change while a call runs. */
export function useSwMicrophone(
  micPermission: MicPermissionState,
  callLive: boolean,
): MicrophoneChoice {
  const inputs = useSwMicrophoneStore((state) => state.inputs);
  const selectedId = useSwMicrophoneStore((state) => state.selectedId);
  const error = useSwMicrophoneStore((state) => state.error);

  // Labels appear once the microphone is allowed, so list again when that changes.
  useEffect(() => {
    void refreshSwMicrophones();
    const devices = navigator.mediaDevices;
    if (!devices?.addEventListener) return;
    const onChange = () => void refreshSwMicrophones();
    devices.addEventListener('devicechange', onChange);
    return () => devices.removeEventListener('devicechange', onChange);
  }, [micPermission]);

  return {
    microphoneInputs: inputs,
    selectedMicrophoneId: selectedId,
    microphoneBusy: callLive,
    microphoneError: error,
    browserSupported: browserSupportsWebRtc(),
    micPermission,
    selectMicrophone: selectSwMicrophone,
    refreshMicrophones: refreshSwMicrophones,
  };
}
