import type { CallAudioSummaryDto, CallDto, OutboundCallPreparationDto } from '@pstn-twilio/shared';
import { useCallback, useEffect, useState } from 'react';

import { api } from '../lib/api-client';
import { recordCallInBrowser } from '../lib/browser-recordings';
import { startOutboundRingback, stopOutboundRingback } from '../lib/outbound-ringback';
import { SendLimiter } from '../lib/send-limiter';

type ConnectionState = 'idle' | 'pending' | 'ringing' | 'open' | 'closed';

type VoiceEventHandler<TArgs extends unknown[] = unknown[]> = (
  ...args: TArgs
) => void | Promise<void>;

type VoiceCall = {
  parameters?: Record<string, string | undefined>;
  // <Parameter> values from the inbound TwiML's <Client>.
  customParameters?: Map<string, string>;
  status?: () => string;
  on?: (event: string, handler: VoiceEventHandler) => void;
  isMuted?: () => boolean;
  mute?: (shouldMute: boolean) => void;
  accept?: (options?: {
    audioConstraints?: MediaTrackConstraints | boolean;
    rtcConstraints?: MediaStreamConstraints;
    rtcConfiguration?: RTCConfiguration;
  }) => void;
  reject?: () => void;
  disconnect?: () => void;
  sendDigits?: (digits: string) => void;
  getLocalStream?: () => MediaStream | undefined;
  getRemoteStream?: () => MediaStream | undefined;
};

type VoiceDeviceRegistrationState = 'destroyed' | 'unregistered' | 'registering' | 'registered';

type VoiceDevice = {
  on: {
    (event: 'incoming', handler: VoiceEventHandler<[VoiceCall]>): void;
    (event: string, handler: VoiceEventHandler): void;
  };
  state?: VoiceDeviceRegistrationState;
  // The Twilio edge the Device is connected through, e.g. 'frankfurt'.
  edge?: string | null;
  register?: () => Promise<void> | void;
  destroy?: () => void;
  disconnectAll?: () => void;
  updateToken?: (token: string) => void;
  audio?: {
    setAudioConstraints: (constraints: MediaTrackConstraints) => Promise<void>;
    setInputDevice?: (deviceId: string) => Promise<void>;
    unsetInputDevice?: () => Promise<void>;
    on?: (event: string, handler: (...args: unknown[]) => void) => void;
    // Whether the SDK plays its own ringtone for incoming calls.
    incoming?: (enabled?: boolean) => boolean;
    // Voice SDK AudioProcessor hook: processes the microphone before it is sent.
    addProcessor?: (processor: SendLimiter, isRemote?: boolean) => Promise<void>;
  };
  connect: (options: {
    params: { selectedNumberId: string; destinationNumber: string; outboundIntentId: string };
    audioConstraints?: MediaTrackConstraints | boolean;
    rtcConstraints?: MediaStreamConstraints;
    rtcConfiguration?: RTCConfiguration;
  }) => VoiceCall | Promise<VoiceCall>;
};

type VoiceDeviceConstructor = new (token: string, options: unknown) => VoiceDevice;

type VoiceSdkError = Error & {
  code?: number;
  description?: string;
  explanation?: string;
  originalError?: VoiceSdkError;
  twilioError?: {
    code?: number;
    description?: string;
    explanation?: string;
    message?: string;
  };
};

type IncomingCall = {
  connection: VoiceCall;
  from?: string;
  // Which of the user's numbers was dialed (E.164).
  calledNumber?: string;
};

type MicPermission = 'unknown' | 'granted' | 'denied' | 'prompt';

// Network quality of the live call, from the SDK's once-a-second WebRTC sample.
export interface CallQuality {
  rttMs: number | null;
  jitterMs: number | null;
  // Share of inbound packets lost over the last sample, 0-100.
  packetLossPct: number | null;
  mos: number | null;
  codec: string | null;
  // Where the call's audio enters Twilio's network, e.g. 'frankfurt'.
  edge: string | null;
  // Audio level over the last second, 0-1: your microphone, and the other side.
  micLevel?: number | null;
  remoteLevel?: number | null;
}

/** A finished call's audio report (levels only, never audio); see CallAudioSummaryDto. */
export type CallAudioSummary = CallAudioSummaryDto;

type RtcSample = {
  rtt?: unknown;
  jitter?: unknown;
  packetsLostFraction?: unknown;
  mos?: unknown;
  codecName?: unknown;
  // 0-32767, as the SDK reports them.
  audioInputLevel?: unknown;
  audioOutputLevel?: unknown;
  totals?: { packetsReceived?: unknown; packetsLost?: unknown; packetsLostFraction?: unknown };
};

// The SDK's audio levels run 0-32767; above 1 % of full scale counts as sound.
const AUDIO_LEVEL_FULL_SCALE = 32767;
const AUDIO_ACTIVE_LEVEL = 0.01;

function audioLevel(value: unknown): number | null {
  const raw = finiteOrNull(value);
  return raw === null ? null : Math.min(1, Math.max(0, raw / AUDIO_LEVEL_FULL_SCALE));
}

function average(values: number[]): number | null {
  return values.length ? values.reduce((sum, v) => sum + v, 0) / values.length : null;
}

function rounded(value: number | null, digits: number): number | null {
  if (value === null) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** Collects one call's samples; `summary()` is what the page shows and the API stores. */
export function createCallAudioAccumulator(edge: () => string | null) {
  const mic: number[] = [];
  const remote: number[] = [];
  const mos: number[] = [];
  const jitter: number[] = [];
  const rtt: number[] = [];
  const warnings = new Set<string>();
  let seconds = 0;
  let codec: string | null = null;
  let totals: RtcSample['totals'] | null = null;
  return {
    add(sample: RtcSample) {
      seconds += 1;
      const micLevel = audioLevel(sample.audioInputLevel);
      const remoteLevel = audioLevel(sample.audioOutputLevel);
      if (micLevel !== null) mic.push(micLevel);
      if (remoteLevel !== null) remote.push(remoteLevel);
      const m = finiteOrNull(sample.mos);
      if (m !== null) mos.push(m);
      const j = finiteOrNull(sample.jitter);
      if (j !== null) jitter.push(j);
      const r = finiteOrNull(sample.rtt);
      if (r !== null) rtt.push(r);
      if (typeof sample.codecName === 'string') codec = sample.codecName;
      if (sample.totals) totals = sample.totals;
    },
    warn(name: string) {
      warnings.add(name);
    },
    summary(): CallAudioSummary | null {
      if (seconds === 0) return null;
      const received = finiteOrNull(totals?.packetsReceived);
      const lost = finiteOrNull(totals?.packetsLost);
      const fraction = finiteOrNull(totals?.packetsLostFraction);
      return {
        seconds,
        micLevel: rounded(average(mic), 4),
        remoteLevel: rounded(average(remote), 4),
        micActiveSeconds: mic.filter((v) => v >= AUDIO_ACTIVE_LEVEL).length,
        remoteActiveSeconds: remote.filter((v) => v >= AUDIO_ACTIVE_LEVEL).length,
        mosAverage: rounded(average(mos), 2),
        mosMin: mos.length ? rounded(Math.min(...mos), 2) : null,
        packetLossPct:
          fraction !== null
            ? rounded(fraction, 2)
            : received !== null && lost !== null && received + lost > 0
              ? rounded((lost / (received + lost)) * 100, 2)
              : null,
        packetsReceived: received,
        packetsLost: lost,
        jitterMsAverage: rounded(average(jitter), 1),
        rttMsAverage: rounded(average(rtt), 1),
        codec,
        edge: edge(),
        warnings: [...warnings],
      };
    },
  };
}

export interface MakeCallOptions {
  // Whether Twilio records the call. Left unset, the API records it.
  recordCall?: boolean;
  // Called once the API has authorized the call, before the Device connects.
  onPrepared?: (prepared: OutboundCallPreparationDto) => void;
}

type VoiceRuntimeState = {
  ready: boolean;
  registered: boolean;
  // Not registered right now, but this Device was before: signaling is being
  // restored rather than set up for the first time.
  reconnecting: boolean;
  recoveryFailed: boolean;
  incoming: IncomingCall | null;
  active: boolean;
  connectionState: ConnectionState;
  identity: string | null;
  error: string | null;
  callNotice: string | null;
  isMuted: boolean;
  canSendDigits: boolean;
  micPermission: MicPermission;
  callQuality: CallQuality | null;
  // Active SDK call-quality warnings, e.g. 'high-rtt' or 'high-packet-loss'.
  qualityWarnings: string[];
  // The audio report of the call that ended last; cleared when the next call starts.
  lastCallAudio: CallAudioSummary | null;
  microphoneInputs: Array<{ deviceId: string; label: string }>;
  selectedMicrophoneId: string;
  microphoneBusy: boolean;
  microphoneError: string | null;
  wakeLockHeld: boolean;
};

export interface UseVoiceDevice extends VoiceRuntimeState {
  init: () => Promise<{ identity: string; expiresAt: string } | null>;
  destroy: () => void;
  retryConnection: () => void;
  micPermission: MicPermission;
  browserSupported: boolean;
  accept: () => Promise<void>;
  reject: () => void;
  hangup: () => void;
  toggleMute: () => void;
  sendDigits: (digits: string) => void;
  makeCall: (
    selectedNumberId: string,
    destinationNumber: string,
    options?: MakeCallOptions,
  ) => Promise<VoiceCall | null>;
  routeCallAudio: (deviceId: string | null) => Promise<boolean>;
  requestMicPermission: () => Promise<boolean>;
  refreshMicrophones: () => Promise<void>;
  selectMicrophone: (deviceId: string) => Promise<void>;
  wakeLockSupported: boolean;
}

const INITIAL_RUNTIME_STATE: VoiceRuntimeState = {
  ready: false,
  registered: false,
  reconnecting: false,
  recoveryFailed: false,
  incoming: null,
  active: false,
  connectionState: 'idle',
  identity: null,
  error: null,
  callNotice: null,
  isMuted: false,
  canSendDigits: false,
  micPermission: 'unknown',
  callQuality: null,
  qualityWarnings: [],
  lastCallAudio: null,
  microphoneInputs: [],
  selectedMicrophoneId: '',
  microphoneBusy: false,
  microphoneError: null,
  wakeLockHeld: false,
};

const NO_CALL_QUALITY = { callQuality: null, qualityWarnings: [] as string[] };

const RECONNECTABLE_ERROR_CODES = new Set([
  20101, 20104, 31005, 31009, 31203, 31204, 31205, 31207, 53000, 53001,
]);
// Codes meaning Twilio rejected the current access token, so recovery needs a
// fresh one. Transport errors (31005/31009) do not: the SDK re-sends its stored
// token when the signaling socket reopens.
const TOKEN_ERROR_CODES = new Set([20101, 20104, 31202, 31204, 31205]);
// Signaling drops the SDK can recover from on its own. Preserve active-call
// controls until the SDK confirms closure or the user hangs up. 53000 is the
// WebSocket closing abnormally (1006), which Android does to Chrome's socket
// whenever the user switches to another app.
const TRANSIENT_SIGNALING_CODES = new Set([31005, 31009, 53000, 53001]);
const TOKEN_REFRESH_WINDOW_MS = 2 * 60_000;
// An idle device can safely fail over sooner than an established call. When an
// edge fails to register a Device, its replacement uses the next edge.
const IDLE_RECOVERY_WINDOW_MS = 8_000;
const MAX_RECOVERY_WINDOW_MS = 30_000;
// On returning to the tab or the network, the SDK normally restores signaling
// within a second or two. If it has not by then, replace the Device instead of
// waiting out the stalled-registration schedule above.
const RESUME_RECOVERY_GRACE_MS = 4_000;
const DTMF_DIGITS_PATTERN = /^[0-9*#w]+$/;
// The browser's full voice processing. Echo cancellation stops the callee
// hearing themselves through the user's speakers; automatic gain keeps a
// quiet microphone audible; noise suppression removes background hiss.
const DEFAULT_AUDIO_CONSTRAINTS: MediaTrackConstraints = {
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
};
// Chrome on Android lists these synthetic microphones, and choosing one routes
// the whole call (microphone and playback) to that Android communication
// device. Without a request it picks a connected headset, else the
// loudspeaker, whose sound the phone's microphone picks back up as echo.
const ANDROID_EARPIECE_INPUT_LABEL = 'Headset earpiece';
const ANDROID_HEADSET_INPUT_LABELS = new Set(['Wired headset', 'Bluetooth headset', 'USB audio']);
// Inputs only Chrome on Android lists, also in its "desktop site" mode, whose
// user agent claims Linux.
const ANDROID_ONLY_INPUT_LABELS = new Set([ANDROID_EARPIECE_INPUT_LABEL, 'Speakerphone']);
// Keeps what the microphone sends under -3 dBFS (lib/send-limiter.ts), except
// on Android (see callProcessing).
const sendLimiter = new SendLimiter();
const MICROPHONE_STORAGE_KEY = 'pstn-twilio.microphone';

type WakeLockSentinelLike = {
  released: boolean;
  release: () => Promise<void>;
  addEventListener?: (type: 'release', listener: () => void) => void;
};

type WakeLockApiLike = {
  request: (type: 'screen') => Promise<WakeLockSentinelLike>;
};

const subscribers = new Set<() => void>();
let voiceSdkPromise: Promise<unknown> | null = null;
// The voice app plays its own ringtone; the console keeps the SDK's.
let sdkIncomingSound = true;

const runtime: {
  state: VoiceRuntimeState;
  device: VoiceDevice | null;
  call: VoiceCall | null;
  expiresAt: string | null;
  tokenRefreshTimer: ReturnType<typeof setTimeout> | null;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  resumeTimer: ReturnType<typeof setTimeout> | null;
  recoveryTimer: ReturnType<typeof setTimeout> | null;
  recoveryStartedAt: number | null;
  deviceStartedAt: number;
  // Index into the configured edges of the edge the next Device uses.
  edgeOffset: number;
  // Whether the current Device has registered at least once.
  deviceRegistered: boolean;
  // Whether the page has stayed visible and online while the current Device
  // tried its edge, so that a failure to register counts against the edge.
  edgeTestFair: boolean;
  generation: number;
  callSequence: number;
  outcomeTimer: ReturnType<typeof setTimeout> | null;
  // Set while a failed Device creation is waiting to be retried.
  initRetryPending: boolean;
  hasRegistered: boolean;
  currentInit: Promise<{ identity: string; expiresAt: string } | null> | null;
  intentionallyDestroyed: boolean;
  registering: boolean;
  reconnectAttempt: number;
  signalingRecoveryPending: boolean;
  tokenRejected: boolean;
  wakeLock: WakeLockSentinelLike | null;
  wakeLockWanted: boolean;
  wakeLockRequest: Promise<void> | null;
  // Resolves when the most recent call has finished, so the next one can be
  // connected without the SDK still holding the old one.
  callClosed: Promise<void>;
} = {
  state: INITIAL_RUNTIME_STATE,
  device: null,
  call: null,
  expiresAt: null,
  tokenRefreshTimer: null,
  reconnectTimer: null,
  resumeTimer: null,
  recoveryTimer: null,
  recoveryStartedAt: null,
  deviceStartedAt: 0,
  edgeOffset: 0,
  deviceRegistered: false,
  edgeTestFair: false,
  generation: 0,
  callSequence: 0,
  outcomeTimer: null,
  initRetryPending: false,
  hasRegistered: false,
  currentInit: null,
  intentionallyDestroyed: false,
  registering: false,
  reconnectAttempt: 0,
  signalingRecoveryPending: false,
  tokenRejected: false,
  wakeLock: null,
  wakeLockWanted: false,
  wakeLockRequest: null,
  callClosed: Promise.resolve(),
};

function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return typeof (value as Promise<T>).then === 'function';
}

function isBrowserSupported(): boolean {
  if (typeof window === 'undefined') return false;
  if (!window.RTCPeerConnection) return false;
  if (!navigator.mediaDevices?.getUserMedia) return false;
  return true;
}

function wakeLockApi(): WakeLockApiLike | null {
  if (typeof navigator === 'undefined') return null;
  return (navigator as Navigator & { wakeLock?: WakeLockApiLike }).wakeLock ?? null;
}

function releaseScreenWakeLock(): void {
  const sentinel = runtime.wakeLock;
  runtime.wakeLock = null;
  setRuntimeState({ wakeLockHeld: false });
  if (sentinel && !sentinel.released) void sentinel.release().catch(() => undefined);
}

async function syncScreenWakeLock(wanted: boolean): Promise<void> {
  runtime.wakeLockWanted = wanted;
  if (!wanted || document.visibilityState !== 'visible') {
    releaseScreenWakeLock();
    return;
  }
  const api = wakeLockApi();
  if (!api || runtime.wakeLock?.released === false) return;
  if (runtime.wakeLockRequest) return runtime.wakeLockRequest;

  runtime.wakeLockRequest = (async () => {
    try {
      const sentinel = await api.request('screen');
      if (!runtime.wakeLockWanted || document.visibilityState !== 'visible') {
        await sentinel.release().catch(() => undefined);
        return;
      }
      runtime.wakeLock = sentinel;
      setRuntimeState({ wakeLockHeld: true });
      sentinel.addEventListener?.('release', () => {
        if (runtime.wakeLock !== sentinel) return;
        runtime.wakeLock = null;
        setRuntimeState({ wakeLockHeld: false });
        if (runtime.wakeLockWanted && document.visibilityState === 'visible') {
          void syncScreenWakeLock(true);
        }
      });
    } catch {
      // Chrome can refuse a wake lock when the battery is low or the page is
      // not visible. Calls remain usable; the UI simply does not claim a lock.
      setRuntimeState({ wakeLockHeld: false });
    }
  })().finally(() => {
    runtime.wakeLockRequest = null;
  });
  return runtime.wakeLockRequest;
}

function subscribe(listener: () => void): () => void {
  subscribers.add(listener);
  return () => subscribers.delete(listener);
}

function emit(): void {
  for (const subscriber of subscribers) subscriber();
}

function setRuntimeState(patch: Partial<VoiceRuntimeState>): void {
  const next = { ...runtime.state, ...patch };
  next.reconnecting = !next.registered && !next.recoveryFailed && runtime.hasRegistered;
  runtime.state = next;
  emit();
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function callCanSendDigits(call: VoiceCall | null): boolean {
  return typeof call?.sendDigits === 'function';
}

function clearTimer(timer: ReturnType<typeof setTimeout> | null): void {
  if (timer) clearTimeout(timer);
}

function getVoiceErrorCode(err: unknown, depth = 0): number | undefined {
  if (!err || typeof err !== 'object' || depth > 4) return undefined;
  const voiceError = err as VoiceSdkError;
  const nested = getVoiceErrorCode(voiceError.twilioError, depth + 1);
  if (nested !== undefined) return nested;
  // SDK Call._onHangup wraps unknown gateway errors in ConnectionError
  // (31005). Those are terminal call errors, not a lost signaling socket.
  if ([31000, 31005, 53000].includes(voiceError.code ?? 0)) {
    const original = getVoiceErrorCode(voiceError.originalError, depth + 1);
    if (original !== undefined) return original;
  }
  return voiceError.code;
}

function isCallHangupError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const error = err as VoiceSdkError;
  return (
    error.code === 31005 &&
    Boolean(error.originalError) &&
    error.message?.includes('Error sent from gateway in HANGUP')
  );
}

function callErrorState(err: unknown): Pick<VoiceRuntimeState, 'error' | 'callNotice'> {
  if (getVoiceErrorCode(err) === 31603) {
    return {
      error: null,
      callNotice:
        'The destination declined the call before it connected (Twilio 31603 / SIP 603). Screening apps and carrier blocks answer with a greeting and then decline; the line itself was not busy. You can place another call.',
    };
  }
  return { error: formatVoiceError(err), callNotice: null };
}

function isMicDeniedError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = getVoiceErrorCode(err);
  if (code === 31401) return true;
  if (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError') return true;
  const msg = (err.message ?? '').toLowerCase();
  return (
    msg.includes('31401') ||
    msg.includes('denied permissions to user media') ||
    msg.includes('permission denied')
  );
}

function formatVoiceError(err: unknown): string {
  if (!err || typeof err !== 'object') return String(err);
  const voiceError = err as VoiceSdkError;
  const code = getVoiceErrorCode(err);
  const explanation =
    voiceError.originalError?.message ??
    voiceError.twilioError?.explanation ??
    voiceError.twilioError?.description ??
    voiceError.twilioError?.message ??
    voiceError.explanation ??
    voiceError.description ??
    voiceError.message;

  if (code === 20101) {
    return 'Twilio rejected the Voice access token (20101). Refresh the page to request a new token; if it persists, run the Twilio diagnostics check.';
  }
  if (code === 31005) {
    return 'Twilio signaling disconnected (31005). The device is reconnecting automatically.';
  }
  if (code === 31009) {
    return 'Twilio transport is unavailable (31009). The device is reconnecting through its configured signaling edges.';
  }
  if (code === 31000) {
    // UnknownError's explanation is a generic "see error details"; the details
    // are in the original error or the message the SDK built the error from.
    const detail = [voiceError.originalError?.message, voiceError.message]
      .map((m) => m?.replace(/^\w+ \(31000\): /, ''))
      .find((m) => m && !/unknown error has occurred/i.test(m));
    return `Twilio reported a call error (31000). ${detail || explanation || 'No further details were supplied.'}`;
  }
  if (code === 13224) {
    return 'The destination carrier rejected this number as not valid (13224). It is most likely disconnected or mistyped; check it in the sheet or move on to the next lead.';
  }
  if (code === 53000) {
    return 'Twilio signaling connection dropped (53000). The device is reconnecting automatically.';
  }
  if (code === 31401 || isMicDeniedError(err)) {
    return 'Microphone permission was denied (31401). The browser or user blocked microphone access. Please allow microphone permissions in your browser settings (click the lock or tune icon next to the address bar) and try again.';
  }
  if (code === 31402) {
    return 'Twilio could not start microphone media (31402). The app is using default audio constraints; close other apps using the microphone, select the OS default microphone, and try again.';
  }
  if (code === 53001) {
    return 'Twilio signaling disconnected (53001). The device is reconnecting automatically.';
  }

  const details = [typeof code === 'number' ? `Twilio ${code}` : null, explanation].filter(Boolean);
  return details.length > 0 ? details.join(': ') : 'The voice SDK reported an unspecified error.';
}

function sanitizeDeviceConfig(config: Record<string, unknown>): Record<string, unknown> {
  const safeConfig: Record<string, unknown> = {};
  const codecPreferences = config.codecPreferences;
  const edge = config.edge;

  if (
    Array.isArray(codecPreferences) &&
    codecPreferences.every((codec) => codec === 'opus' || codec === 'pcmu')
  ) {
    safeConfig.codecPreferences = [...codecPreferences];
  }
  if (
    typeof edge === 'string' ||
    (Array.isArray(edge) &&
      edge.length > 0 &&
      edge.every((candidate) => typeof candidate === 'string'))
  ) {
    safeConfig.edge = Array.isArray(edge) ? [...edge] : edge;
  }

  for (const option of ['dscp', 'closeProtection', 'enableImprovedSignalingErrorPrecision']) {
    if (typeof config[option] === 'boolean') safeConfig[option] = config[option];
  }
  if (typeof config.logLevel === 'number' && Number.isInteger(config.logLevel)) {
    safeConfig.logLevel = config.logLevel;
  }
  if (
    typeof config.tokenRefreshMs === 'number' &&
    Number.isInteger(config.tokenRefreshMs) &&
    config.tokenRefreshMs >= 1_000
  ) {
    safeConfig.tokenRefreshMs = config.tokenRefreshMs;
  }
  if (
    typeof config.maxCallSignalingTimeoutMs === 'number' &&
    Number.isInteger(config.maxCallSignalingTimeoutMs) &&
    config.maxCallSignalingTimeoutMs >= 0 &&
    config.maxCallSignalingTimeoutMs <= 30_000
  ) {
    safeConfig.maxCallSignalingTimeoutMs = config.maxCallSignalingTimeoutMs;
  }

  return safeConfig;
}

function isRegisterStateError(err: unknown): boolean {
  return (
    err instanceof Error &&
    err.message.includes('Attempt to register when device is in state') &&
    err.message.includes('Must be "unregistered"')
  );
}

function getDeviceRegistrationState(
  device: VoiceDevice | null,
): VoiceDeviceRegistrationState | undefined {
  return device?.state;
}

function markDeviceRegistered(): void {
  clearTimer(runtime.reconnectTimer);
  runtime.reconnectTimer = null;
  runtime.reconnectAttempt = 0;
  runtime.signalingRecoveryPending = false;
  clearTimer(runtime.recoveryTimer);
  runtime.recoveryTimer = null;
  runtime.recoveryStartedAt = null;
  runtime.hasRegistered = true;
  runtime.deviceRegistered = true;
  setRuntimeState({
    ready: true,
    registered: true,
    recoveryFailed: false,
    error: null,
  });
}

function markDeviceRegistering(): void {
  setRuntimeState({
    ready: false,
    registered: false,
  });
}

function disposeCurrentDevice(resetState: boolean): void {
  runtime.generation += 1;
  runtime.callSequence += 1;
  runtime.intentionallyDestroyed = true;
  stopOutboundRingback();
  runtime.wakeLockWanted = false;
  releaseScreenWakeLock();
  clearTimer(runtime.tokenRefreshTimer);
  clearTimer(runtime.reconnectTimer);
  clearTimer(runtime.resumeTimer);
  clearTimer(runtime.recoveryTimer);
  clearTimer(runtime.outcomeTimer);
  runtime.tokenRefreshTimer = null;
  runtime.reconnectTimer = null;
  runtime.resumeTimer = null;
  runtime.recoveryTimer = null;
  runtime.outcomeTimer = null;
  runtime.initRetryPending = false;
  runtime.registering = false;
  runtime.reconnectAttempt = 0;
  runtime.signalingRecoveryPending = false;
  runtime.tokenRejected = false;
  runtime.call = null;
  // Whatever was up went with the device.
  runtime.callClosed = Promise.resolve();

  // Detach first so the old Device's teardown events (unregistered, error)
  // fail the `runtime.device !== device` guard and cannot leak into the next
  // Device, e.g. when switching to another phone number.
  const device = runtime.device;
  runtime.device = null;
  runtime.deviceRegistered = false;
  runtime.edgeTestFair = false;
  try {
    device?.destroy?.();
  } catch {
    /* noop */
  }

  runtime.expiresAt = null;
  runtime.currentInit = null;

  if (resetState) {
    runtime.recoveryStartedAt = null;
    runtime.edgeOffset = 0;
    runtime.hasRegistered = false;
    runtime.state = {
      ...INITIAL_RUNTIME_STATE,
      micPermission: runtime.state.micPermission,
      microphoneInputs: runtime.state.microphoneInputs,
      selectedMicrophoneId: runtime.state.selectedMicrophoneId,
    };
    emit();
  }
}

function isAndroidAudio(inputs: Array<{ label: string }>): boolean {
  return (
    inputs.some((input) => ANDROID_ONLY_INPUT_LABELS.has(input.label)) ||
    (typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent))
  );
}

// Avoid adding browser gain on Android's communication input. Keep echo
// cancellation and noise suppression; elsewhere AGC keeps quiet mics audible.
// This is a gain-staging precaution, not a diagnosis of carrier/network quality.
function processingConstraints(inputs: Array<{ label: string }>): MediaTrackConstraints {
  return isAndroidAudio(inputs)
    ? { ...DEFAULT_AUDIO_CONSTRAINTS, autoGainControl: false }
    : DEFAULT_AUDIO_CONSTRAINTS;
}

// Processing for a microphone about to be captured for a call. Android also
// skips the send limiter: its Web Audio engine sits between the microphone and
// the call and delays every word, on top of the long way to US numbers. The
// rare peak above -3 dBFS then reaches the encoder as it is.
function callProcessing(inputs: Array<{ label: string }>): MediaTrackConstraints {
  sendLimiter.enabled = !isAndroidAudio(inputs);
  return processingConstraints(inputs);
}

// Microphone constraints for a call. On an Android phone with no headset this
// requests the earpiece, so the other party is heard through the top speaker
// held to the ear. Everywhere else the browser's default device is kept.
async function callAudioConstraints(
  selectedId = runtime.state.selectedMicrophoneId,
): Promise<MediaTrackConstraints> {
  let inputs: MediaDeviceInfo[] = [];
  try {
    const devices = (await navigator.mediaDevices?.enumerateDevices?.()) ?? [];
    inputs = devices.filter((device) => device.kind === 'audioinput');
  } catch {
    if (selectedId)
      throw new Error(
        'Could not check the selected microphone. Refresh microphones or choose Automatic.',
      );
    return callProcessing(runtime.state.microphoneInputs);
  }
  const processing = callProcessing(inputs);
  if (selectedId) {
    if (!inputs.some((device) => device.deviceId === selectedId)) {
      throw new Error(
        'The selected microphone is unavailable. Choose another microphone or Automatic.',
      );
    }
    return { ...processing, deviceId: { exact: selectedId } };
  }
  if (inputs.some((device) => ANDROID_HEADSET_INPUT_LABELS.has(device.label))) {
    return processing;
  }
  const earpiece = inputs.find((device) => device.label === ANDROID_EARPIECE_INPUT_LABEL);
  if (!earpiece?.deviceId) return processing;
  // `ideal` rather than `exact`: if the earpiece disappears, fall back to
  // another microphone instead of failing the call.
  return { ...processing, deviceId: { ideal: earpiece.deviceId } };
}

async function refreshMicrophones(): Promise<void> {
  try {
    const devices = (await navigator.mediaDevices?.enumerateDevices?.()) ?? [];
    setRuntimeState({
      microphoneInputs: devices
        .filter((device) => device.kind === 'audioinput' && device.deviceId)
        .map((device, i) => ({
          deviceId: device.deviceId,
          label: device.label || `Microphone ${i + 1}`,
        })),
    });
  } catch {
    setRuntimeState({
      microphoneError: 'Could not list microphones. Check browser permissions and try again.',
    });
  }
}

function requestedInputDevice(constraints: MediaTrackConstraints): string | undefined {
  const selected = constraints.deviceId as { exact?: string; ideal?: string } | undefined;
  return selected?.exact ?? selected?.ideal;
}

async function selectMicrophone(deviceId: string): Promise<void> {
  if (runtime.state.microphoneBusy) return;
  setRuntimeState({ microphoneBusy: true, microphoneError: null });
  try {
    const constraints = await callAudioConstraints(deviceId);
    if (runtime.state.active) {
      const audio = runtime.device?.audio;
      if (!audio?.setInputDevice)
        throw new Error(
          'This browser cannot switch microphones during a call. Try again after hanging up.',
        );
      const requestedDeviceId = requestedInputDevice(constraints);
      if (requestedDeviceId) {
        // Automatic keeps the Android earpiece policy when Chrome exposes it;
        // an attached headset is left to Chrome's default route.
        await audio.setInputDevice(requestedDeviceId);
      } else {
        // unsetInputDevice is forbidden during a live Twilio call.
        await audio.setInputDevice('default');
      }
    }
    setRuntimeState({ selectedMicrophoneId: deviceId });
    try {
      window.localStorage.setItem(MICROPHONE_STORAGE_KEY, deviceId);
    } catch {
      /* session only */
    }
  } catch (err) {
    setRuntimeState({ microphoneError: err instanceof Error ? err.message : String(err) });
  } finally {
    setRuntimeState({ microphoneBusy: false });
  }
}

/** Turn the Twilio SDK's own incoming-call ringtone on or off. */
export function setSdkIncomingSound(enabled: boolean): void {
  sdkIncomingSound = enabled;
  try {
    runtime.device?.audio?.incoming?.(enabled);
  } catch {
    /* older SDK without the toggle */
  }
}

/**
 * Route the live call through another audio input, e.g. Android's synthetic
 * "Speakerphone" or "Headset earpiece" devices. Not saved as the default.
 */
async function routeCallAudio(deviceId: string | null): Promise<boolean> {
  const audio = runtime.device?.audio;
  if (!runtime.state.active || !audio?.setInputDevice) return false;
  try {
    await audio.setInputDevice(deviceId ?? 'default');
    return true;
  } catch (err) {
    setRuntimeState({ microphoneError: err instanceof Error ? err.message : String(err) });
    return false;
  }
}

function releaseMicrophone(): void {
  void runtime.device?.audio?.unsetInputDevice?.().catch(() => undefined);
}

async function prepareCallAudio(device: VoiceDevice): Promise<MediaTrackConstraints> {
  const constraints = await callAudioConstraints();
  const { deviceId: _deviceId, ...processing } = constraints;
  // Enumeration can reveal Android inputs after init (including desktop-site
  // mode). The SDK's selected-input capture uses these stored constraints,
  // rather than the ones passed later to connect/accept.
  await device.audio?.setAudioConstraints(processing);
  const requestedDeviceId = requestedInputDevice(constraints);
  if (requestedDeviceId) {
    if (!device.audio?.setInputDevice) {
      if (runtime.state.selectedMicrophoneId) {
        throw new Error(
          'Chrome could not select the requested microphone. Choose Automatic and try again.',
        );
      }
      return constraints;
    }
    // Twilio recommends selecting the device before connect/accept. Passing a
    // deviceId inside rtcConstraints can race the SDK's own media acquisition.
    await device.audio.setInputDevice(requestedDeviceId);
  }
  // The device is chosen above; keep only the voice processing settings.
  return processing;
}

async function refreshVoiceToken(): Promise<void> {
  const device = runtime.device;
  if (!device) return;

  const next = await api.voice.token();
  if (runtime.device !== device || runtime.intentionallyDestroyed) return;
  device.updateToken?.(next.token);
  runtime.expiresAt = next.expiresAt;
  runtime.tokenRejected = false;
  setRuntimeState({ identity: next.identity });
  scheduleTokenRefresh(next.expiresAt);
}

function tokenNeedsRefresh(): boolean {
  if (runtime.tokenRejected || !runtime.expiresAt) return true;
  return new Date(runtime.expiresAt).getTime() - Date.now() < TOKEN_REFRESH_WINDOW_MS;
}

function scheduleTokenRefresh(expiresAt: string): void {
  clearTimer(runtime.tokenRefreshTimer);
  const expiresMs = new Date(expiresAt).getTime() - Date.now();
  const delay = Math.max(5_000, Math.min(expiresMs - 60_000, 50 * 60_000));

  runtime.tokenRefreshTimer = setTimeout(async () => {
    const device = runtime.device;
    try {
      await refreshVoiceToken();
    } catch (err) {
      if (runtime.device !== device) return;
      setRuntimeState({ error: formatVoiceError(err) });
      scheduleReconnect();
    }
  }, delay);
}

function pageCanConnect(): boolean {
  return (
    (typeof document === 'undefined' || document.visibilityState !== 'hidden') &&
    (typeof navigator === 'undefined' || navigator.onLine !== false)
  );
}

// A Device that tries to register while Android has the page in the background,
// or while the phone is offline, learns nothing about its edge.
function spoilEdgeTest(): void {
  if (!pageCanConnect()) runtime.edgeTestFair = false;
}

function replaceForRecovery(): void {
  // Never destroy a live or waiting incoming call just to refresh registration.
  if (runtime.state.active || runtime.state.incoming) return;
  // Move on to the next edge only when this Device's edge failed to register it
  // although the page stayed visible and online. Otherwise start again from the
  // first, nearest edge: a Device that registered was cut off by the network or
  // by Android (every app switch closes Chrome's socket), not by its edge, and
  // a farther edge carries the call's audio a longer way.
  const edgeFailed = !runtime.deviceRegistered && runtime.edgeTestFair;
  runtime.edgeOffset = edgeFailed ? runtime.edgeOffset + 1 : 0;
  disposeCurrentDevice(false);
  void initVoiceDevice(isBrowserSupported());
}

function watchRecovery(): void {
  if (runtime.recoveryTimer || runtime.state.recoveryFailed) return;
  if (runtime.recoveryStartedAt === null) {
    runtime.recoveryStartedAt = Date.now();
    runtime.deviceStartedAt = Date.now();
  }
  runtime.recoveryTimer = setTimeout(() => {
    runtime.recoveryTimer = null;
    if (runtime.intentionallyDestroyed || runtime.state.registered) return;
    if (Date.now() - runtime.recoveryStartedAt! >= MAX_RECOVERY_WINDOW_MS) {
      clearTimer(runtime.reconnectTimer);
      clearTimer(runtime.resumeTimer);
      runtime.reconnectTimer = null;
      runtime.resumeTimer = null;
      if (!runtime.state.active && !runtime.state.incoming) disposeCurrentDevice(false);
      setRuntimeState({
        ready: false,
        registered: false,
        recoveryFailed: true,
        error:
          'Voice connection could not recover within 30 seconds. Check Wi-Fi/mobile data or VPN, then tap Reconnect voice. An existing call is not redialed automatically.',
      });
      return;
    }
    if (
      runtime.device &&
      !runtime.currentInit &&
      Date.now() - runtime.deviceStartedAt >= IDLE_RECOVERY_WINDOW_MS &&
      !runtime.state.active &&
      !runtime.state.incoming
    ) {
      replaceForRecovery();
      return;
    }
    watchRecovery();
  }, 1_000);
}

function retryVoiceConnection(): void {
  if (runtime.state.active || runtime.state.incoming) return;
  runtime.recoveryStartedAt = null;
  setRuntimeState({ recoveryFailed: false, error: null });
  replaceForRecovery();
}

function scheduleReconnect(): void {
  if (runtime.intentionallyDestroyed || runtime.state.recoveryFailed || !runtime.device) return;
  watchRecovery();
  if (runtime.reconnectTimer) return;

  const delay = Math.min(15_000, 1_000 * 2 ** Math.min(runtime.reconnectAttempt, 4));
  runtime.reconnectAttempt += 1;
  markDeviceRegistering();

  runtime.reconnectTimer = setTimeout(async () => {
    runtime.reconnectTimer = null;
    const device = runtime.device;
    if (runtime.intentionallyDestroyed || !device) return;

    // Only push a new token when the current one is expiring or was rejected.
    // Device.updateToken() publishes on the signaling socket; while that socket
    // is down the SDK emits 31009, which would re-trigger this reconnect loop.
    if (tokenNeedsRefresh()) {
      try {
        await refreshVoiceToken();
      } catch (err) {
        if (runtime.device !== device) return;
        setRuntimeState({ error: formatVoiceError(err) });
        scheduleReconnect();
        return;
      }
    }
    if (runtime.device !== device) return;

    const refreshedState = getDeviceRegistrationState(device);
    if (refreshedState === 'registered' && !runtime.signalingRecoveryPending) {
      markDeviceRegistered();
      return;
    }
    if (refreshedState === 'registering' || runtime.signalingRecoveryPending) {
      scheduleReconnect();
      return;
    }

    await registerCurrentDevice();
  }, delay);
}

// scheduleReconnect() needs a Device to recover. When creating one failed
// (e.g. the token request ran before the network was back), retry creation.
function scheduleInitRetry(): void {
  if (
    runtime.intentionallyDestroyed ||
    runtime.state.recoveryFailed ||
    runtime.device ||
    runtime.reconnectTimer
  )
    return;
  watchRecovery();

  const delay = Math.min(15_000, 1_000 * 2 ** Math.min(runtime.reconnectAttempt, 4));
  runtime.reconnectAttempt += 1;
  runtime.initRetryPending = true;

  runtime.reconnectTimer = setTimeout(() => {
    runtime.reconnectTimer = null;
    runtime.initRetryPending = false;
    if (runtime.intentionallyDestroyed || runtime.device) return;
    void initVoiceDevice(isBrowserSupported());
  }, delay);
}

async function registerCurrentDevice(): Promise<void> {
  const device = runtime.device;
  if (!device || runtime.intentionallyDestroyed || runtime.registering) return;

  const state = getDeviceRegistrationState(device);
  if (state === 'registered' && !runtime.signalingRecoveryPending) {
    markDeviceRegistered();
    return;
  }
  if (state === 'registering') {
    markDeviceRegistering();
    return;
  }
  if (state && state !== 'unregistered') return;

  runtime.registering = true;
  setRuntimeState({ ready: false });
  watchRecovery();
  try {
    await device.register?.();
  } catch (err) {
    if (runtime.device !== device) return;
    if (isRegisterStateError(err)) {
      const nextState = getDeviceRegistrationState(device);
      if (nextState === 'registered') {
        markDeviceRegistered();
        return;
      }
      if (nextState === 'registering') {
        markDeviceRegistering();
        scheduleReconnect();
        return;
      }
      markDeviceRegistering();
      scheduleReconnect();
      return;
    }
    setRuntimeState({
      ready: false,
      registered: false,
      error: formatVoiceError(err),
    });
    scheduleReconnect();
  } finally {
    if (runtime.device === device) runtime.registering = false;
  }
}

async function ensureDeviceForOutbound(expectedIdentity: string): Promise<VoiceDevice | null> {
  // A Device holding an older identity cannot place this call; replace it.
  if (runtime.device && runtime.state.identity && runtime.state.identity !== expectedIdentity) {
    disposeCurrentDevice(true);
  }

  if (!runtime.device) await initVoiceDevice(isBrowserSupported());
  if (runtime.state.identity !== expectedIdentity) {
    setRuntimeState({
      error:
        'Voice device identity does not match the prepared outbound call. Retrying will request a fresh Twilio token.',
    });
    return null;
  }
  return runtime.device;
}

/**
 * What the caller should be told once a call has ended without connecting.
 *
 * Twilio reports the destination's own leg separately, and that leg's SIP
 * response is the one thing that explains the outcome: 603/600/604 is a decline
 * from the destination's network (phone screeners, spam blocks — they often
 * play a greeting first, which sounds like someone picking up), 486/480 is a
 * genuinely busy line, and 404 with Twilio 13224 is a number that does not
 * exist. A call that was answered is never described as busy or declined.
 */
export function callOutcomeNotice(call: CallDto | null | undefined): string | null {
  if (!call) return null;
  // answeredAt is written when the two legs were bridged: someone picked up.
  if (call.answeredAt || call.status === 'IN_PROGRESS' || call.status === 'COMPLETED') return null;
  const sip = call.sipResponseCode ?? null;
  const errorCode = call.errorCode ?? null;
  switch (call.status) {
    case 'BUSY':
      if (sip === 603 || sip === 600 || sip === 604) {
        return `The destination's network declined the call before it connected (SIP ${sip}). A phone screener or a carrier block answers with a greeting and then declines, so the line was not busy — try their main line or move on.`;
      }
      if (sip === 486) return 'The line was busy (SIP 486). You can place another call.';
      if (sip === 480) {
        return 'The destination is switched off or out of reach (SIP 480). You can place another call.';
      }
      return 'The destination is busy or declined the call. You can place another call.';
    case 'NO_ANSWER':
      return 'No answer. The destination did not answer the call. You can place another call.';
    case 'CANCELED':
      return 'Call canceled. You can place another call.';
    case 'FAILED':
      if (errorCode === '13224' || sip === 404) {
        return 'The destination carrier rejected this number as not valid (13224). It is most likely disconnected or mistyped; check it in the sheet or move on to the next lead.';
      }
      return 'The call failed at the destination or carrier. Check the number before trying again.';
    default:
      return null;
  }
}

/**
 * Sends the audio report to the API, filed under the call: an outbound call is the
 * browser's own leg; an answered incoming call is filed under the caller's leg (its parent).
 * Best effort: a report that cannot be delivered changes nothing on the call.
 */
async function reportCallAudio(conn: VoiceCall, summary: CallAudioSummary): Promise<void> {
  const callSid = conn.parameters?.CallSid;
  if (!callSid) return;
  try {
    await api.calls.reportAudio({
      callSid,
      parentCallSid: conn.customParameters?.get('parentCallSid') ?? undefined,
      audio: summary,
    });
  } catch {
    // Kept on the page all the same.
  }
}

async function reconcileCallOutcome(
  prepared: OutboundCallPreparationDto,
  sequence: number,
  attempt = 0,
): Promise<void> {
  const isCurrent = () =>
    runtime.callSequence === sequence && !runtime.state.active && !runtime.state.incoming;
  if (!isCurrent()) return;
  try {
    const call = await api.calls.byOutboundIntent(
      prepared.selectedNumberId,
      prepared.outboundIntentId,
    );
    if (!isCurrent()) return;
    const notice = callOutcomeNotice(call);
    if (call && notice) {
      setRuntimeState({
        callNotice: notice,
        // A call outcome must not hide a simultaneous network failure.
        ...(call.status === 'FAILED' ||
        runtime.signalingRecoveryPending ||
        runtime.state.recoveryFailed
          ? {}
          : { error: null }),
      });
      return;
    }
    if (call && (call.status === 'COMPLETED' || call.answeredAt)) return;
  } catch {
    // Keep the SDK error if the callback/API cannot confirm the outcome.
  }
  if (isCurrent() && attempt < 3) {
    runtime.outcomeTimer = setTimeout(() => {
      runtime.outcomeTimer = null;
      void reconcileCallOutcome(prepared, sequence, attempt + 1);
    }, 1_500);
  }
}

function attachCallListeners(conn: VoiceCall, prepared?: OutboundCallPreparationDto): void {
  clearTimer(runtime.outcomeTimer);
  runtime.outcomeTimer = null;
  const sequence = ++runtime.callSequence;
  runtime.call = conn;
  void syncScreenWakeLock(true);
  // Twilio keeps the browser's leg unanswered until the callee answers, so an
  // outgoing call is silent until then. Ring back locally so the caller hears
  // that the phone is ringing from the moment the call is placed.
  const outgoing = Boolean(prepared);
  if (outgoing) startOutboundRingback();
  const stopRinging = () => {
    if (outgoing) stopOutboundRingback();
  };
  // "Hang up & next" connects the next call before the SDK has let go of this
  // one; this promise is what the next connect waits on.
  let markClosed: () => void = () => undefined;
  runtime.callClosed = new Promise<void>((resolve) => {
    markClosed = resolve;
  });
  setRuntimeState({
    active: true,
    error: null,
    callNotice: null,
    connectionState: 'pending',
    isMuted: Boolean(conn?.isMuted?.()),
    canSendDigits: callCanSendDigits(conn),
    lastCallAudio: null,
    ...NO_CALL_QUALITY,
  });
  const audio = createCallAudioAccumulator(() => runtime.device?.edge ?? null);
  let audioReported = false;
  // Before any guard: a local hangup drops runtime.call first, and the report must still
  // be taken once, when the SDK lets the call go.
  const settleAudio = () => {
    if (audioReported) return;
    audioReported = true;
    const summary = audio.summary();
    if (!summary) return;
    // Not over a newer call's state: a "Hang up & next" call may already be up.
    if (!runtime.call || runtime.call === conn) setRuntimeState({ lastCallAudio: summary });
    void reportCallAudio(conn, summary);
  };

  conn.on?.('ringing', () => {
    if (runtime.call === conn) setRuntimeState({ connectionState: 'ringing' });
  });
  conn.on?.('sample', (sample) => {
    if (runtime.call !== conn) return;
    const s = (sample ?? {}) as RtcSample;
    audio.add(s);
    setRuntimeState({
      callQuality: {
        rttMs: finiteOrNull(s.rtt),
        jitterMs: finiteOrNull(s.jitter),
        packetLossPct: finiteOrNull(s.packetsLostFraction),
        mos: finiteOrNull(s.mos),
        codec: typeof s.codecName === 'string' ? s.codecName : null,
        edge: runtime.device?.edge ?? null,
        micLevel: audioLevel(s.audioInputLevel),
        remoteLevel: audioLevel(s.audioOutputLevel),
      },
    });
  });
  conn.on?.('warning', (name) => {
    if (typeof name === 'string') audio.warn(name);
    if (runtime.call !== conn || typeof name !== 'string') return;
    if (runtime.state.qualityWarnings.includes(name)) return;
    setRuntimeState({ qualityWarnings: [...runtime.state.qualityWarnings, name] });
  });
  conn.on?.('warning-cleared', (name) => {
    if (runtime.call !== conn || typeof name !== 'string') return;
    setRuntimeState({
      qualityWarnings: runtime.state.qualityWarnings.filter((warning) => warning !== name),
    });
  });
  conn.on?.('accept', () => {
    if (runtime.call !== conn) return;
    stopRinging();
    setRuntimeState({
      connectionState: 'open',
      active: true,
      error: null,
      canSendDigits: callCanSendDigits(conn),
    });
  });
  const finish = () => {
    // Before the guard: the next call waits for the SDK to let this one go,
    // even when this page already dropped its own reference (hangup).
    markClosed();
    settleAudio();
    if (runtime.call !== conn) return;
    stopRinging();
    releaseMicrophone();
    void syncScreenWakeLock(false);
    runtime.call = null;
    setRuntimeState({
      connectionState: 'closed',
      active: false,
      isMuted: false,
      canSendDigits: false,
      ...NO_CALL_QUALITY,
    });
    if (prepared) void reconcileCallOutcome(prepared, sequence);
  };
  conn.on?.('disconnect', finish);
  conn.on?.('cancel', finish);
  conn.on?.('reject', finish);
  conn.on?.('transportClose', () => {
    // The SDK can close a not-yet-connected call without emitting disconnect.
    // It updates status just after transportClose; inspect it on the next tick.
    queueMicrotask(() => {
      if (runtime.call === conn && conn.status?.() === 'closed') finish();
    });
  });
  conn.on?.('reconnecting', (err) => {
    if (runtime.call !== conn) return;
    setRuntimeState({
      error: err ? formatVoiceError(err) : 'Call connection lost. Reconnecting…',
    });
  });
  conn.on?.('reconnected', () => {
    if (runtime.call === conn) setRuntimeState({ error: null });
  });
  conn.on?.('error', (err) => {
    if (runtime.call !== conn) return;
    const code = getVoiceErrorCode(err) ?? 0;
    const isDenied = isMicDeniedError(err);
    // The SDK reports media hiccups as 31000 without ending the call; only hang
    // up when it says the call is no longer up.
    const sdkKeepsCall = code === 31000 && ['open', 'reconnecting'].includes(conn.status?.() ?? '');
    if ((TRANSIENT_SIGNALING_CODES.has(code) && !isCallHangupError(err)) || sdkKeepsCall) {
      // Keep the call usable (hangup, mute, DTMF) while the SDK restores
      // signaling; the 'disconnect' handler cleans up if recovery fails.
      setRuntimeState({ error: formatVoiceError(err) });
    } else {
      // The SDK can emit error before disconnect. Close it before releasing
      // its input stream, and ignore any later events from this old call.
      try {
        conn.disconnect?.();
      } catch {
        /* already closing */
      }
      finish();
      setRuntimeState({
        ...callErrorState(err),
        active: false,
        connectionState: 'closed',
        canSendDigits: false,
        ...NO_CALL_QUALITY,
        ...(isDenied ? { micPermission: 'denied' as const } : {}),
      });
    }
    if (TOKEN_ERROR_CODES.has(code)) runtime.tokenRejected = true;
    if (RECONNECTABLE_ERROR_CODES.has(code) && !isCallHangupError(err)) {
      runtime.signalingRecoveryPending = true;
      scheduleReconnect();
    }
  });
}

function attachDeviceListeners(device: VoiceDevice): void {
  device.on('registered', () => {
    if (runtime.device !== device) return;
    markDeviceRegistered();
  });

  device.on('unregistered', () => {
    if (runtime.device !== device) return;
    runtime.signalingRecoveryPending = true;
    setRuntimeState({ ready: false, registered: false });
    scheduleReconnect();
  });

  // Device emits registering/registered. reconnecting/reconnected belong to
  // Call, not Device; tests must follow the SDK's actual event contract.
  device.on('registering', () => {
    if (runtime.device !== device) return;
    markDeviceRegistering();
    watchRecovery();
  });

  // The SDK can destroy itself (e.g. on page lifecycle events). Only an
  // intentional dispose should leave the softphone without a Device.
  device.on('destroyed', () => {
    if (runtime.device !== device || runtime.intentionallyDestroyed) return;
    disposeCurrentDevice(false);
    void initVoiceDevice(isBrowserSupported());
  });

  // Twilio's AudioHelper observes Android route changes (for example a
  // Bluetooth headset being connected) more reliably than the browser event.
  device.audio?.on?.('deviceChange', () => void refreshMicrophones());

  device.on('tokenWillExpire', async () => {
    if (runtime.device !== device) return;
    try {
      await refreshVoiceToken();
    } catch (err) {
      if (runtime.device !== device) return;
      setRuntimeState({ error: formatVoiceError(err) });
      scheduleReconnect();
    }
  });

  device.on('incoming', (conn: VoiceCall) => {
    if (runtime.device !== device) return;
    setRuntimeState({
      incoming: {
        connection: conn,
        from: conn.parameters?.From,
        calledNumber: conn.customParameters?.get('calledNumber'),
      },
    });
    const clearIncoming = () => {
      if (runtime.state.incoming?.connection === conn) setRuntimeState({ incoming: null });
    };
    conn.on?.('cancel', clearIncoming);
    conn.on?.('disconnect', clearIncoming);
    conn.on?.('error', (err) => {
      if (runtime.state.incoming?.connection !== conn) return;
      setRuntimeState({ incoming: null, ...callErrorState(err) });
    });
  });

  device.on('error', (err, associatedCall) => {
    if (runtime.device !== device) return;
    if (
      associatedCall &&
      associatedCall !== runtime.call &&
      associatedCall !== runtime.state.incoming?.connection
    )
      return;
    const code = getVoiceErrorCode(err);
    const isDenied = isMicDeniedError(err);
    // With no call up, a signaling drop (Android closes Chrome's socket on every
    // app switch) is shown by the Reconnecting state; a red error would only
    // linger after the SDK recovers. A recovery that fails still reports one.
    const idleSignalingDrop =
      !runtime.state.active &&
      !runtime.state.incoming &&
      TRANSIENT_SIGNALING_CODES.has(code ?? 0) &&
      !isCallHangupError(err);
    if (!idleSignalingDrop) {
      setRuntimeState({
        ...callErrorState(err),
        ...(isDenied ? { micPermission: 'denied' as const } : {}),
      });
    }
    if (TOKEN_ERROR_CODES.has(code ?? 0)) runtime.tokenRejected = true;
    if (RECONNECTABLE_ERROR_CODES.has(code ?? 0) && !isCallHangupError(err)) {
      runtime.signalingRecoveryPending = true;
      scheduleReconnect();
    }
  });
}

// One Device per signed-in user, shared by every page: its identity rings for
// inbound calls to all of the user's numbers and places their outbound calls.
async function initVoiceDevice(
  browserSupported: boolean,
): Promise<{ identity: string; expiresAt: string } | null> {
  // After a failed recovery, only Reconnect voice builds a new Device.
  if (runtime.state.recoveryFailed) return null;
  if (!browserSupported) {
    setRuntimeState({
      error: 'This browser does not support WebRTC. Use the latest Chrome, Edge, or Firefox.',
    });
    return null;
  }

  if (runtime.device) {
    const state = getDeviceRegistrationState(runtime.device);
    if (state === 'registered' && !runtime.signalingRecoveryPending) {
      markDeviceRegistered();
    } else if (state !== 'registering' && !runtime.signalingRecoveryPending) {
      void registerCurrentDevice();
    }
    return runtime.state.identity && runtime.expiresAt
      ? { identity: runtime.state.identity, expiresAt: runtime.expiresAt }
      : null;
  }

  if (runtime.currentInit) return runtime.currentInit;

  const generation = ++runtime.generation;
  runtime.currentInit = (async () => {
    if (runtime.initRetryPending) {
      clearTimer(runtime.reconnectTimer);
      runtime.reconnectTimer = null;
      runtime.initRetryPending = false;
    }
    runtime.intentionallyDestroyed = false;
    runtime.deviceStartedAt = Date.now();
    setRuntimeState({
      ready: false,
      registered: false,
      incoming: null,
      active: false,
      connectionState: 'idle',
      error: null,
    });
    watchRecovery();

    try {
      const tokenPromise = api.voice.token();
      const sdkPromise = (voiceSdkPromise ??= import('@twilio/voice-sdk').catch((err: unknown) => {
        voiceSdkPromise = null;
        throw err;
      }));
      const configPromise = api.voice.deviceConfig();
      const [tokenResp, sdk, config] = await Promise.all([tokenPromise, sdkPromise, configPromise]);
      if (runtime.generation !== generation) return null;
      const typedSdk = sdk as {
        Device?: VoiceDeviceConstructor;
        default?: VoiceDeviceConstructor;
      };
      const Device = typedSdk.Device ?? typedSdk.default;
      if (!Device) throw new Error('Twilio Voice SDK Device export was not found');

      const options = sanitizeDeviceConfig(config);
      if (Array.isArray(options.edge)) {
        // One edge per Device. Given a list, the SDK steps down it after each
        // failed reconnect (e.g. while Android has Chrome in the background),
        // then stays wherever it connects, possibly an edge far from the user
        // that every call's audio then has to reach over the public internet.
        // replaceForRecovery() picks the next edge only when this one fails.
        const edges = options.edge as string[];
        options.edge = edges[runtime.edgeOffset % edges.length];
      }
      const device = new Device(tokenResp.token, options);
      runtime.device = device;
      runtime.deviceRegistered = false;
      runtime.edgeTestFair = pageCanConnect();
      if (!sdkIncomingSound) {
        try {
          device.audio?.incoming?.(false);
        } catch {
          /* older SDK without the toggle */
        }
      }
      if (device.audio && typeof device.audio.setAudioConstraints === 'function') {
        try {
          await device.audio.setAudioConstraints(
            processingConstraints(runtime.state.microphoneInputs),
          );
        } catch {
          // ignore
        }
      }
      try {
        await device.audio?.addProcessor?.(sendLimiter);
      } catch {
        // Calls still work, just without the limiter.
      }
      if (runtime.generation !== generation) return null;
      runtime.expiresAt = tokenResp.expiresAt;
      runtime.intentionallyDestroyed = false;
      attachDeviceListeners(device);
      setRuntimeState({ identity: tokenResp.identity });
      scheduleTokenRefresh(tokenResp.expiresAt);
      void registerCurrentDevice();
      return { identity: tokenResp.identity, expiresAt: tokenResp.expiresAt };
    } catch (err) {
      if (runtime.generation !== generation) return null;
      setRuntimeState({ error: formatVoiceError(err) });
      if (runtime.device) scheduleReconnect();
      else scheduleInitRetry();
      return null;
    } finally {
      if (runtime.generation === generation) runtime.currentInit = null;
    }
  })();

  return runtime.currentInit;
}

async function makeVoiceCall(
  selectedNumberId: string,
  destinationNumber: string,
  options: MakeCallOptions = {},
): Promise<VoiceCall | null> {
  if (runtime.call || runtime.state.active || runtime.state.incoming) return null;
  if (runtime.state.recoveryFailed) return null;
  if (runtime.signalingRecoveryPending) {
    setRuntimeState({
      callNotice: 'Voice is reconnecting after the connection dropped. Try again in a moment.',
    });
    return null;
  }
  clearTimer(runtime.outcomeTimer);
  runtime.outcomeTimer = null;
  runtime.callSequence += 1;
  setRuntimeState({ error: null, callNotice: null });
  if (runtime.state.micPermission === 'denied') {
    setRuntimeState({
      error:
        'Microphone permission was denied (31401). The browser or user blocked microphone access. Please allow microphone permissions in your browser settings (click the lock or tune icon next to the address bar) and try again.',
    });
    return null;
  }

  const initialized = await initVoiceDevice(isBrowserSupported());
  if (!initialized) {
    setRuntimeState({
      error:
        runtime.state.error ??
        'Voice device could not initialize with Twilio. Check the connection status and retry.',
    });
    scheduleReconnect();
    return null;
  }
  if (!runtime.state.registered || runtime.signalingRecoveryPending) {
    setRuntimeState({
      error: 'The voice connection is not ready. Wait for Registered or tap Reconnect voice.',
    });
    return null;
  }
  const generation = runtime.generation;
  const device = runtime.device;

  // The API authorises the call while the microphone is being opened, instead
  // of one after the other: on the Dial page's "Next" both are what the caller
  // waits through before the phone starts ringing.
  const audioPromise = device ? prepareCallAudio(device) : null;
  const audioRejection = audioPromise?.then(
    () => null,
    (err: unknown) => err as Error,
  );

  let prepared;
  try {
    prepared = await api.voice.prepareOutbound(
      selectedNumberId,
      destinationNumber,
      options.recordCall,
    );
  } catch (err) {
    // Leave the microphone exactly as it was.
    if (audioRejection) void audioRejection.then(() => releaseMicrophone());
    if (runtime.generation !== generation) return null;
    setRuntimeState({ error: err instanceof Error ? err.message : String(err) });
    return null;
  }
  if (runtime.generation !== generation || runtime.signalingRecoveryPending) {
    if (audioRejection) void audioRejection.then(() => releaseMicrophone());
    return null;
  }
  options.onPrepared?.(prepared);

  const activeDevice = await ensureDeviceForOutbound(prepared.identity);
  if (!activeDevice) {
    if (audioRejection) void audioRejection.then(() => releaseMicrophone());
    setRuntimeState({
      error:
        'Voice device could not initialize with Twilio. Check the connection status and retry.',
    });
    scheduleReconnect();
    return null;
  }

  try {
    // A different Device (the identity changed with the selected number) means
    // the microphone was prepared on the old one: prepare it again here.
    let audio: MediaTrackConstraints;
    if (activeDevice !== device || !audioPromise) {
      if (audioRejection) void audioRejection.then(() => releaseMicrophone());
      audio = await prepareCallAudio(activeDevice);
    } else {
      const audioError = await audioRejection;
      if (audioError) throw audioError;
      audio = await audioPromise;
    }
    if (runtime.device !== activeDevice) return null;
    if (runtime.signalingRecoveryPending) {
      releaseMicrophone();
      return null;
    }
    const conn = await connectOutgoing(activeDevice, prepared, audio);
    if (runtime.device !== activeDevice) {
      conn.disconnect?.();
      return null;
    }
    attachCallListeners(conn, prepared);
    return conn;
  } catch (err) {
    if (runtime.device !== activeDevice) return null;
    const isDenied = isMicDeniedError(err);
    releaseMicrophone();
    setRuntimeState({
      ...callErrorState(err),
      ...(isDenied ? { micPermission: 'denied' as const } : {}),
    });
    if (RECONNECTABLE_ERROR_CODES.has(getVoiceErrorCode(err) ?? 0) && !isCallHangupError(err)) {
      runtime.signalingRecoveryPending = true;
      scheduleReconnect();
    }
    return null;
  }
}

// A Device still tearing down the call that was just hung up throws "A Call is
// already active" if the next one is connected too quickly, which is exactly
// what "Hang up & next" does. Wait for the previous call to close, then
// connect, and retry once if the SDK still refuses.
const PREVIOUS_CALL_TIMEOUT_MS = 2_500;
const DEVICE_IDLE_TIMEOUT_MS = 1_500;
const DEVICE_IDLE_POLL_MS = 40;

function deviceHasLiveCall(device: VoiceDevice): boolean {
  const internals = device as VoiceDevice & { calls?: unknown; _activeCall?: unknown };
  if (Array.isArray(internals.calls) && internals.calls.length > 0) return true;
  // The SDK keeps an answered call out of `calls` and in this field; it is the
  // same field Device.connect() checks before throwing.
  return internals._activeCall != null;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForIdleDevice(device: VoiceDevice, timeoutMs: number): Promise<void> {
  // Counted attempts rather than a clock: this must not depend on the system
  // time (tests freeze it, and a suspended tab stops it).
  const attempts = Math.ceil(timeoutMs / DEVICE_IDLE_POLL_MS);
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (!deviceHasLiveCall(device)) return;
    await delay(DEVICE_IDLE_POLL_MS);
  }
}

async function connectOutgoing(
  device: VoiceDevice,
  prepared: OutboundCallPreparationDto,
  audio: MediaTrackConstraints,
): Promise<VoiceCall> {
  const params = {
    selectedNumberId: prepared.selectedNumberId,
    destinationNumber: prepared.destinationNumber,
    outboundIntentId: prepared.outboundIntentId,
  };
  const connect = async () => {
    const result = device.connect({ params, audioConstraints: audio, rtcConstraints: { audio } });
    return isPromiseLike(result) ? await result : result;
  };
  // The previous call's own 'disconnect', with a cap so a stuck SDK delays the
  // next call by at most this much.
  await Promise.race([runtime.callClosed, delay(PREVIOUS_CALL_TIMEOUT_MS)]);
  await waitForIdleDevice(device, DEVICE_IDLE_TIMEOUT_MS);
  try {
    return await connect();
  } catch (err) {
    if (!(err instanceof Error) || !err.message.includes('A Call is already active')) throw err;
    await waitForIdleDevice(device, DEVICE_IDLE_TIMEOUT_MS);
    return connect();
  }
}

async function acceptIncomingCall(): Promise<void> {
  const conn = runtime.state.incoming?.connection;
  const device = runtime.device;
  if (!conn) return;
  if (!device) {
    setRuntimeState({
      error: 'The Chrome voice device is no longer available. Refresh the page and try again.',
    });
    return;
  }
  if (runtime.state.micPermission === 'denied') {
    setRuntimeState({
      error:
        'Microphone permission was denied (31401). The browser or user blocked microphone access. Please allow microphone permissions in your browser settings (click the lock or tune icon next to the address bar) and try again.',
    });
    return;
  }
  try {
    const audio = await prepareCallAudio(device);
    // The caller may have hung up while the devices were being listed.
    if (runtime.state.incoming?.connection !== conn) {
      if (!runtime.call) releaseMicrophone();
      return;
    }
    attachCallListeners(conn);
    recordIncomingCall(conn, runtime.state.incoming?.from);
    conn.accept?.({ audioConstraints: audio, rtcConstraints: { audio } });
    setRuntimeState({ incoming: null });
  } catch (err) {
    const isDenied = isMicDeniedError(err);
    if (runtime.call === conn) hangupCall();
    else releaseMicrophone();
    setRuntimeState({
      ...callErrorState(err),
      ...(isDenied ? { micPermission: 'denied' as const } : {}),
    });
  }
}

// Answered incoming calls are recorded in this browser unless the number's
// setting is off (the inbound TwiML says which). A browser that cannot record
// asks Twilio to record the call instead.
function recordIncomingCall(conn: VoiceCall, from: string | undefined): void {
  if (conn.customParameters?.get('recordCall') === 'false') return;
  const parentCallSid = conn.customParameters?.get('parentCallSid') ?? null;
  const recording = recordCallInBrowser(conn, {
    direction: 'inbound',
    counterpart: from ?? '',
    callSid: parentCallSid,
  });
  if (recording) return;
  const callSid = parentCallSid ?? conn.parameters?.CallSid;
  if (!callSid) return;
  conn.on?.('accept', () => {
    api.recordings.startTwilioBackup(callSid).catch(() => undefined);
  });
}

function rejectIncomingCall(): void {
  const conn = runtime.state.incoming?.connection;
  if (!conn) return;
  try {
    conn.reject?.();
  } catch (err) {
    setRuntimeState({ error: formatVoiceError(err) });
  } finally {
    void syncScreenWakeLock(false);
    setRuntimeState({ incoming: null });
  }
}

function hangupCall(): void {
  try {
    stopOutboundRingback();
    runtime.call?.disconnect?.();
    runtime.device?.disconnectAll?.();
  } catch (err) {
    setRuntimeState({ error: formatVoiceError(err) });
  } finally {
    releaseMicrophone();
    void syncScreenWakeLock(false);
    runtime.call = null;
    setRuntimeState({
      active: false,
      isMuted: false,
      connectionState: 'closed',
      canSendDigits: false,
      ...NO_CALL_QUALITY,
    });
  }
}

function toggleMute(): void {
  const conn = runtime.call;
  if (!conn) return;
  try {
    const next = !conn.isMuted?.();
    conn.mute?.(next);
    setRuntimeState({ isMuted: next });
  } catch (err) {
    setRuntimeState({ error: formatVoiceError(err) });
  }
}

function sendDtmfDigits(digits: string): void {
  const normalized = digits.trim();
  if (!normalized) return;
  if (!DTMF_DIGITS_PATTERN.test(normalized)) {
    setRuntimeState({ error: 'DTMF digits can only contain 0-9, *, #, or wait pauses.' });
    return;
  }

  const conn = runtime.call;
  if (!conn?.sendDigits) {
    setRuntimeState({
      error: 'No active call is available for DTMF tones.',
      canSendDigits: false,
    });
    return;
  }

  try {
    conn.sendDigits(normalized);
    setRuntimeState({ error: null, canSendDigits: true });
  } catch (err) {
    setRuntimeState({ error: formatVoiceError(err) });
  }
}

async function requestMicrophonePermission(): Promise<boolean> {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
    setRuntimeState({
      micPermission: 'denied',
      error: 'This browser cannot start microphone media for WebRTC calls.',
    });
    return false;
  }

  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: processingConstraints(runtime.state.microphoneInputs),
    });
    try {
      await refreshMicrophones();
    } finally {
      stream.getTracks().forEach((track) => track.stop());
    }
    setRuntimeState({
      micPermission: 'granted',
      error:
        runtime.state.error?.includes('31401') || runtime.state.error?.includes('Microphone')
          ? null
          : runtime.state.error,
    });
    return true;
  } catch (err) {
    setRuntimeState({
      micPermission: 'denied',
      error: formatVoiceError(
        Object.assign(err instanceof Error ? err : new Error(String(err)), { code: 31401 }),
      ),
    });
    return false;
  }
}

let recoveryListenersInstalled = false;

function replaceStalledDevice(): void {
  runtime.resumeTimer = null;
  if (runtime.intentionallyDestroyed || !runtime.device || runtime.state.registered) return;
  if (runtime.state.active || runtime.currentInit) return;
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
  replaceForRecovery();
}

function recoverNow(): void {
  if (runtime.state.recoveryFailed && document.visibilityState !== 'hidden') {
    retryVoiceConnection();
    return;
  }
  if (runtime.intentionallyDestroyed) return;
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
  // A signaling socket that died while the tab was in the background can still
  // read as registered for a moment after it returns, so check again shortly.
  if (runtime.device && !runtime.resumeTimer) {
    runtime.resumeTimer = setTimeout(replaceStalledDevice, RESUME_RECOVERY_GRACE_MS);
  }
  if (runtime.state.registered) return;
  // Back online or visible again: retry now instead of waiting out the backoff.
  if (runtime.initRetryPending) {
    clearTimer(runtime.reconnectTimer);
    runtime.reconnectTimer = null;
    runtime.initRetryPending = false;
    runtime.reconnectAttempt = 0;
    void initVoiceDevice(isBrowserSupported());
    return;
  }
  if (!runtime.device) return;
  clearTimer(runtime.reconnectTimer);
  runtime.reconnectTimer = null;
  runtime.reconnectAttempt = 0;
  scheduleReconnect();
}

function installRecoveryListeners(): void {
  if (recoveryListenersInstalled || typeof window === 'undefined') return;
  recoveryListenersInstalled = true;
  window.addEventListener('online', recoverNow);
  window.addEventListener('pageshow', recoverNow);
  document.addEventListener('visibilitychange', recoverNow);
  window.addEventListener('offline', spoilEdgeTest);
  document.addEventListener('visibilitychange', spoilEdgeTest);
  // General safety net: if the Voice SDK ever emits an unhandled rejection with
  // a reconnectable error code, recover gracefully instead of surfacing it to
  // the user. SDK 2.18.5 fixes a false token error after signaling drops, but
  // retain the handler as a safety net for other reconnectable SDK failures.
  window.addEventListener('unhandledrejection', (event) => {
    const code = getVoiceErrorCode(event.reason);
    if (
      !code ||
      !RECONNECTABLE_ERROR_CODES.has(code) ||
      !runtime.device ||
      isCallHangupError(event.reason)
    )
      return;
    event.preventDefault();
    runtime.signalingRecoveryPending = true;
    scheduleReconnect();
  });
}

export function useVoiceDevice(): UseVoiceDevice {
  const [snapshot, setSnapshot] = useState<VoiceRuntimeState>(runtime.state);
  const [browserSupported] = useState<boolean>(isBrowserSupported);

  useEffect(() => subscribe(() => setSnapshot(runtime.state)), []);
  useEffect(() => installRecoveryListeners(), []);

  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible' && runtime.wakeLockWanted) {
        void syncScreenWakeLock(true);
      } else if (document.visibilityState !== 'visible') {
        releaseScreenWakeLock();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, []);

  useEffect(() => {
    try {
      setRuntimeState({
        selectedMicrophoneId: window.localStorage.getItem(MICROPHONE_STORAGE_KEY) ?? '',
      });
    } catch {
      /* session only */
    }
    void refreshMicrophones();
    const onChange = () => {
      void refreshMicrophones();
    };
    navigator.mediaDevices?.addEventListener?.('devicechange', onChange);
    return () => navigator.mediaDevices?.removeEventListener?.('devicechange', onChange);
  }, []);

  useEffect(() => {
    if (typeof navigator === 'undefined' || !navigator.permissions?.query) return;
    let cancelled = false;
    navigator.permissions
      .query({ name: 'microphone' as PermissionName })
      .then((status) => {
        if (cancelled) return;
        setRuntimeState({ micPermission: status.state as MicPermission });
        status.onchange = () => {
          if (!cancelled) setRuntimeState({ micPermission: status.state as MicPermission });
        };
      })
      .catch(() => {
        // Permissions API not available for "microphone" on this browser; ignore.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const init = useCallback(() => initVoiceDevice(browserSupported), [browserSupported]);

  const destroy = useCallback(() => disposeCurrentDevice(true), []);

  return {
    ...snapshot,
    init,
    destroy,
    retryConnection: retryVoiceConnection,
    browserSupported,
    accept: acceptIncomingCall,
    reject: rejectIncomingCall,
    hangup: hangupCall,
    toggleMute,
    sendDigits: sendDtmfDigits,
    makeCall: makeVoiceCall,
    routeCallAudio,
    requestMicPermission: requestMicrophonePermission,
    refreshMicrophones,
    selectMicrophone,
    wakeLockHeld: snapshot.wakeLockHeld,
    wakeLockSupported: Boolean(wakeLockApi()),
  };
}
