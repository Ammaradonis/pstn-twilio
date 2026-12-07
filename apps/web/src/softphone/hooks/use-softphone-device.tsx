import type {
  SoftphoneBootstrapDto,
  SoftphoneCallState,
  SoftphoneLinkState,
  SoftphoneOutboundPreparationDto,
  SoftphoneRegistrationDto,
} from '@pstn-twilio/shared';
import { useCallback, useEffect, useState } from 'react';

import { startRingback, stopRingback } from '../lib/ringback';
import {
  audioConstraints,
  type RemoteCall,
  type RemoteCallEvent,
  type SoftphoneTransport,
  type TransportLinkState,
} from '../lib/sip-transport';
import { softphoneApi } from '../lib/softphone-api';
import { describeSoftphoneError, type SoftphoneProblem } from '../lib/softphone-errors';

/**
 * The softphone device runtime.
 *
 * One module-level store with subscribers, mirroring the *shape* of
 * `apps/web/src/hooks/use-voice-device.tsx` and none of its Twilio-specific logic.
 * There is exactly one SIP stack per browser tab, however many components read it:
 * `initSoftphone` is idempotent, so a page that renders again (or two components
 * that both ask for the device) never opens a second WebSocket.
 *
 * The invariants below are the whole point of this file. Each has a test in
 * `use-softphone-device.test.tsx`.
 *
 *   I1. The call timer only advances in `answered`, and `answeredAt` is set from the
 *       SIP confirmation, never from placing the call.
 *   I2. Link state and call state are independent. A registration failure during a
 *       call does not change what the call is doing.
 *   I3. Exactly one code path issues an INVITE, and it is reachable only from an
 *       explicit user action. A reconnect never redials, and a second click while a
 *       call is being placed does nothing.
 *   I4. A call reaches a terminal state only on a SIP event or an explicit local
 *       give-up — never on a timer.
 *   I5. Exactly one ringback generator, started on `calling`/`ringing` and stopped on
 *       every terminal transition.
 *   I6. `answered` requires a confirmation; progress/183 is `ringing`.
 */

export type TransportFactory = (credentials: SoftphoneRegistrationDto) => SoftphoneTransport;

/** The WebSocket to the call server, on its own axis. */
export type SoftphoneSocketState = 'idle' | 'connecting' | 'connected' | 'disconnected';

/** SIP registration, on its own axis: a connected socket is not a registered device. */
export type SoftphoneRegistrationState = 'unregistered' | 'registering' | 'registered' | 'failed';

/**
 * `denied` means the browser blocks the site (the user has to change a setting);
 * `unavailable` means there is no usable microphone at all.
 */
export type SoftphoneMicPermission = 'unknown' | 'prompt' | 'granted' | 'denied' | 'unavailable';

/** Whether the far end's audio is actually playing. */
export type SoftphoneRemoteAudio = 'none' | 'starting' | 'playing' | 'blocked';

export interface AudioDeviceOption {
  id: string;
  label: string;
}

export interface SoftphoneActiveCall {
  callId: string | null;
  providerCallId: string | null;
  direction: 'INBOUND' | 'OUTBOUND' | null;
  state: SoftphoneCallState;
  remoteNumber: string | null;
  startedAt: number | null;
  answeredAt: number | null;
  isMuted: boolean;
  isHeld: boolean;
  notice: string | null;
  remoteAudio: SoftphoneRemoteAudio;
  /** Keys sent on this call, in order, so the operator can see what left. */
  dtmfSent: string;
}

export interface SoftphoneRuntimeState {
  initialized: boolean;
  /** Bootstrap or credential issuance is in flight. */
  starting: boolean;
  linkState: SoftphoneLinkState;
  linkDetail: string | null;
  socketState: SoftphoneSocketState;
  registrationState: SoftphoneRegistrationState;
  /** A SIP user agent exists and has been started on this tab. */
  deviceStarted: boolean;
  online: boolean;
  sipUsername: string | null;
  credentialExpiresAt: string | null;
  deviceId: string | null;
  micPermission: SoftphoneMicPermission;
  micError: string | null;
  audioInputs: AudioDeviceOption[];
  audioOutputs: AudioDeviceOption[];
  /** `null` means the browser's default device. */
  selectedInputId: string | null;
  selectedOutputId: string | null;
  /** Whether this browser can route call audio to a chosen speaker (`setSinkId`). */
  outputSelectable: boolean;
  /** Populated once bootstrap + credential issuance succeed. */
  bootstrap: SoftphoneBootstrapDto | null;
  call: SoftphoneActiveCall;
  error: string | null;
  /** The last API failure, with the technical detail kept apart from the message. */
  problem: SoftphoneProblem | null;
  /** True once bounded recovery has failed and the user must act. */
  manualReconnectRequired: boolean;
  diagnosticNote: string | null;
}

const IDLE_CALL: SoftphoneActiveCall = {
  callId: null,
  providerCallId: null,
  direction: null,
  state: 'none',
  remoteNumber: null,
  startedAt: null,
  answeredAt: null,
  isMuted: false,
  isHeld: false,
  notice: null,
  remoteAudio: 'none',
  dtmfSent: '',
};

function outputSelectionSupported(): boolean {
  return (
    typeof HTMLMediaElement !== 'undefined' &&
    typeof (HTMLMediaElement.prototype as { setSinkId?: unknown }).setSinkId === 'function'
  );
}

function initialState(): SoftphoneRuntimeState {
  return {
    initialized: false,
    starting: false,
    linkState: 'idle',
    linkDetail: null,
    socketState: 'idle',
    registrationState: 'unregistered',
    deviceStarted: false,
    online: typeof navigator === 'undefined' ? true : navigator.onLine !== false,
    sipUsername: null,
    credentialExpiresAt: null,
    deviceId: null,
    micPermission: 'unknown',
    micError: null,
    audioInputs: [],
    audioOutputs: [],
    selectedInputId: readStoredDevice(MIC_KEY),
    selectedOutputId: readStoredDevice(SPEAKER_KEY),
    outputSelectable: outputSelectionSupported(),
    bootstrap: null,
    call: IDLE_CALL,
    error: null,
    problem: null,
    manualReconnectRequired: false,
    diagnosticNote: null,
  };
}

// ---------------------------------------------------------------------------
// Bounded recovery. Same standards as the Twilio runtime, different constants
// because the failure modes differ: SIP registration has an explicit expiry, so
// waiting longer is safe, but a stuck stack must still end in a manual action.
// ---------------------------------------------------------------------------

export const RECONNECT_MIN_MS = 1_000;
export const RECONNECT_MAX_MS = 15_000;
export const MAX_RECOVERY_ATTEMPTS = 5;
export const KEEPALIVE_MIN_MS = 10_000;
/** A credential is replaced this long before it expires. */
export const CREDENTIAL_REFRESH_LEAD_MS = 5 * 60_000;
/** How long a finished call's outcome stays on screen before the dialer resets. */
export const CALL_OUTCOME_VISIBLE_MS = 4_000;
/**
 * After the user hangs up, how long to wait for the call server to confirm before
 * releasing the call on this device anyway. This is the "explicit local give-up"
 * of I4: it follows a user action, never a timer on its own.
 */
export const HANGUP_CONFIRM_MS = 8_000;

const MIC_KEY = 'pstn-twilio.softphone.microphone';
const SPEAKER_KEY = 'pstn-twilio.softphone.speaker';

let state: SoftphoneRuntimeState = initialState();
const subscribers = new Set<() => void>();
let transport: SoftphoneTransport | null = null;
let activeCall: RemoteCall | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
let credentialTimer: ReturnType<typeof setTimeout> | null = null;
let outcomeTimer: ReturnType<typeof setTimeout> | null = null;
let hangupTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectAttempts = 0;
let currentCredentials: SoftphoneRegistrationDto | null = null;
let initPromise: Promise<SoftphoneBootstrapDto | null> | null = null;
/**
 * Bumped by every teardown. A start-up that began before the teardown checks it
 * after each await and stops, so an abandoned start can never open a second SIP
 * stack next to the one a later start opens.
 */
let generation = 0;
/** Set while a call is being placed, before any state a second click could read. */
let placingCall = false;
/** The page that owned the device went away during a call; release it afterwards. */
let releaseWhenIdle = false;
/** A credential refresh fell due during a call; do it when the call ends. */
let refreshWhenIdle = false;
let remoteAudio: HTMLAudioElement | null = null;
let removeEnvironmentListeners: (() => void) | null = null;

/**
 * Translates the transport's link states into the portal's vocabulary.
 *
 * They are not the same list on purpose. The transport knows about sockets
 * (`connected`), while the portal describes what the *device* can do. A connected
 * socket that has not registered is "registering", not "registered" — the difference
 * is whether an incoming call would actually ring.
 */
export function mapTransportLink(link: TransportLinkState): SoftphoneLinkState {
  switch (link) {
    case 'idle':
      return 'idle';
    case 'connecting':
      return 'connecting';
    case 'connected':
      // Socket up, registration pending.
      return 'registering';
    case 'registered':
      return 'registered';
    case 'unregistered':
      return 'reconnecting';
    case 'disconnected':
      return 'reconnecting';
    case 'registration-failed':
      return 'reconnecting';
    default:
      return 'idle';
  }
}

/** The socket and registration axes each transport event moves. */
export function axesFor(link: TransportLinkState): {
  socket?: SoftphoneSocketState;
  registration?: SoftphoneRegistrationState;
} {
  switch (link) {
    case 'idle':
      return { socket: 'idle', registration: 'unregistered' };
    case 'connecting':
      return { socket: 'connecting' };
    case 'connected':
      return { socket: 'connected', registration: 'registering' };
    case 'registered':
      return { socket: 'connected', registration: 'registered' };
    case 'unregistered':
      return { registration: 'unregistered' };
    case 'registration-failed':
      return { registration: 'failed' };
    case 'disconnected':
      return { socket: 'disconnected', registration: 'unregistered' };
    default:
      return {};
  }
}

function emit(): void {
  for (const subscriber of subscribers) {
    try {
      subscriber();
    } catch {
      // A broken subscriber must not stop the others.
    }
  }
}

function setState(patch: Partial<SoftphoneRuntimeState>): void {
  state = { ...state, ...patch };
  emit();
}

function setCall(patch: Partial<SoftphoneActiveCall>): void {
  state = { ...state, call: { ...state.call, ...patch } };
  emit();
}

export function subscribe(listener: () => void): () => void {
  subscribers.add(listener);
  return () => subscribers.delete(listener);
}

export function getState(): SoftphoneRuntimeState {
  return state;
}

function clearTimers(): void {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  if (keepaliveTimer) clearInterval(keepaliveTimer);
  if (credentialTimer) clearTimeout(credentialTimer);
  if (outcomeTimer) clearTimeout(outcomeTimer);
  if (hangupTimer) clearTimeout(hangupTimer);
  reconnectTimer = null;
  keepaliveTimer = null;
  credentialTimer = null;
  outcomeTimer = null;
  hangupTimer = null;
}

/** For tests only: tears everything down and restores the initial state. */
export function resetSoftphoneRuntimeForTests(): void {
  generation += 1;
  clearTimers();
  reconnectAttempts = 0;
  transport?.stop();
  transport = null;
  activeCall = null;
  currentCredentials = null;
  initPromise = null;
  placingCall = false;
  releaseWhenIdle = false;
  refreshWhenIdle = false;
  removeEnvironmentListeners?.();
  removeEnvironmentListeners = null;
  detachRemoteAudio();
  remoteAudio?.remove();
  remoteAudio = null;
  state = initialState();
  stopRingback();
  emit();
}

// ---------------------------------------------------------------------------
// Device identity
// ---------------------------------------------------------------------------

const DEVICE_ID_KEY = 'pstn-twilio.softphone.device-id';

export function resolveDeviceId(): string {
  if (typeof window === 'undefined') return 'server-device-00000000';
  const existing = window.localStorage.getItem(DEVICE_ID_KEY);
  if (existing && /^[A-Za-z0-9_-]{8,64}$/.test(existing)) return existing;
  const created =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID().replace(/[^A-Za-z0-9_-]/g, '')
      : Array.from(
          { length: 24 },
          () => 'abcdefghijklmnopqrstuvwxyz0123456789'[Math.floor(Math.random() * 36)],
        ).join('');
  window.localStorage.setItem(DEVICE_ID_KEY, created);
  return created;
}

export function deviceLabel(): { name: string; platform: string } {
  if (typeof navigator === 'undefined') return { name: 'Browser', platform: 'unknown' };
  const ua = navigator.userAgent;
  const platform = /Android/i.test(ua)
    ? 'Android'
    : /iPhone|iPad|iPod/i.test(ua)
      ? 'iOS'
      : /Mac OS X/i.test(ua)
        ? 'macOS'
        : /Windows/i.test(ua)
          ? 'Windows'
          : /Linux/i.test(ua)
            ? 'Linux'
            : 'unknown';
  const browser = /Edg\//i.test(ua)
    ? 'Edge'
    : /Chrome\//i.test(ua)
      ? 'Chrome'
      : /Firefox\//i.test(ua)
        ? 'Firefox'
        : /Safari\//i.test(ua)
          ? 'Safari'
          : 'Browser';
  return { name: `${platform} · ${browser}`, platform };
}

// ---------------------------------------------------------------------------
// Audio devices. Device ids are not secrets; they are remembered per browser so
// the operator's headset is still chosen tomorrow.
// ---------------------------------------------------------------------------

function readStoredDevice(key: string): string | null {
  try {
    const value = typeof window === 'undefined' ? null : window.localStorage.getItem(key);
    return value && value.length <= 256 ? value : null;
  } catch {
    return null;
  }
}

function storeDevice(key: string, id: string | null): void {
  try {
    if (id) window.localStorage.setItem(key, id);
    else window.localStorage.removeItem(key);
  } catch {
    // Storage blocked: the choice still applies to this visit.
  }
}

export async function refreshAudioDevices(): Promise<void> {
  const media = typeof navigator === 'undefined' ? undefined : navigator.mediaDevices;
  if (!media?.enumerateDevices) return;
  let devices: MediaDeviceInfo[];
  try {
    devices = await media.enumerateDevices();
  } catch {
    return;
  }
  const label = (device: MediaDeviceInfo, kind: string, index: number) =>
    device.label || (device.deviceId === 'default' ? 'System default' : `${kind} ${index + 1}`);
  const audioInputs = devices
    .filter((device) => device.kind === 'audioinput' && device.deviceId)
    .map((device, index) => ({ id: device.deviceId, label: label(device, 'Microphone', index) }));
  const audioOutputs = devices
    .filter((device) => device.kind === 'audiooutput' && device.deviceId)
    .map((device, index) => ({ id: device.deviceId, label: label(device, 'Speaker', index) }));
  // A remembered device that is no longer plugged in falls back to the default
  // rather than failing the next call with an over-constrained request.
  const selectedInputId =
    state.selectedInputId && audioInputs.some((device) => device.id === state.selectedInputId)
      ? state.selectedInputId
      : audioInputs.length
        ? null
        : state.selectedInputId;
  const selectedOutputId =
    state.selectedOutputId && audioOutputs.some((device) => device.id === state.selectedOutputId)
      ? state.selectedOutputId
      : audioOutputs.length
        ? null
        : state.selectedOutputId;
  setState({ audioInputs, audioOutputs, selectedInputId, selectedOutputId });
}

function micFailure(error: unknown): { permission: SoftphoneMicPermission; message: string } {
  const name = error instanceof Error ? error.name : '';
  if (name === 'NotAllowedError' || name === 'SecurityError' || name === 'PermissionDeniedError') {
    return {
      permission: 'denied',
      message:
        'Microphone access is blocked for this site. Allow it in the browser’s site settings, then press Reconnect.',
    };
  }
  if (
    name === 'NotFoundError' ||
    name === 'OverconstrainedError' ||
    name === 'DevicesNotFoundError'
  ) {
    return { permission: 'unavailable', message: 'No microphone was found on this device.' };
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return {
      permission: 'unavailable',
      message: 'The microphone could not start. Another app may be using it.',
    };
  }
  return {
    permission: 'denied',
    message:
      error instanceof Error && error.message
        ? `Microphone unavailable: ${error.message}`
        : 'Microphone permission was refused.',
  };
}

/** Reads the permission without prompting, where the browser can tell. */
async function readMicPermission(): Promise<PermissionState | null> {
  try {
    const permissions = typeof navigator === 'undefined' ? undefined : navigator.permissions;
    if (!permissions?.query) return null;
    const status = await permissions.query({ name: 'microphone' as PermissionName });
    status.onchange = () => {
      if (status.state === 'denied') {
        setState({
          micPermission: 'denied',
          micError: micFailure({ name: 'NotAllowedError' }).message,
        });
      } else if (state.micPermission === 'denied') {
        // Unblocked in the site settings: say so, the next Reconnect will work.
        setState({
          micPermission: status.state === 'granted' ? 'granted' : 'prompt',
          micError: null,
        });
      }
    };
    return status.state;
  } catch {
    return null;
  }
}

async function requestMicrophone(): Promise<void> {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
    setState({
      micPermission: 'unavailable',
      micError: 'This browser cannot capture audio here. It needs HTTPS and a current browser.',
      linkState: 'media-unavailable',
    });
    return;
  }
  const known = await readMicPermission();
  if (known === 'prompt' && state.micPermission === 'unknown')
    setState({ micPermission: 'prompt' });
  try {
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia(
        audioConstraints({ microphoneId: state.selectedInputId }),
      );
    } catch (error) {
      // A remembered microphone that is gone (unplugged, or its id changed) must not
      // take the whole softphone down. Fall back to the system default once and
      // forget the stale choice; any other failure is reported as it is.
      const name = error instanceof Error ? error.name : '';
      if (!state.selectedInputId || !['NotFoundError', 'OverconstrainedError'].includes(name))
        throw error;
      stream = await navigator.mediaDevices.getUserMedia(audioConstraints({ microphoneId: null }));
      storeDevice(MIC_KEY, null);
      setState({
        selectedInputId: null,
        diagnosticNote: 'The microphone chosen earlier is not available; using the system default.',
      });
    }
    for (const track of stream.getTracks()) track.stop();
    setState({ micPermission: 'granted', micError: null });
    // Labels are only readable after a grant.
    await refreshAudioDevices();
  } catch (error) {
    const failure = micFailure(error);
    setState({
      micPermission: failure.permission,
      micError: failure.message,
      // Media is not a link problem, but calling is impossible, so the link state
      // says so plainly instead of claiming to be connected.
      linkState: 'media-unavailable',
    });
  }
}

/** Chooses the microphone; on a live call the new one takes over immediately. */
export async function selectMicrophone(id: string | null): Promise<void> {
  storeDevice(MIC_KEY, id);
  setState({ selectedInputId: id });
  if (!activeCall || !['answered', 'held', 'connecting'].includes(state.call.state)) return;
  try {
    const stream = await navigator.mediaDevices.getUserMedia(
      audioConstraints({ microphoneId: id }),
    );
    const track = stream.getAudioTracks()[0];
    if (!track) throw new Error('The chosen microphone produced no audio track.');
    await activeCall.replaceMicrophone(track);
  } catch (error) {
    setState({
      error: `Could not switch the microphone: ${
        error instanceof Error ? error.message : 'unknown error'
      }. The call keeps the previous one.`,
    });
  }
}

/** Chooses the speaker for call audio, where the browser allows it. */
export async function selectSpeaker(id: string | null): Promise<void> {
  storeDevice(SPEAKER_KEY, id);
  setState({ selectedOutputId: id });
  await applySpeaker();
}

async function applySpeaker(): Promise<void> {
  const element = remoteAudio as
    | (HTMLAudioElement & { setSinkId?(id: string): Promise<void> })
    | null;
  if (!element?.setSinkId || !state.outputSelectable) return;
  try {
    await element.setSinkId(state.selectedOutputId ?? '');
  } catch (error) {
    setState({
      error: `Could not use that speaker: ${
        error instanceof Error ? error.message : 'unknown error'
      }. Audio stays on the previous one.`,
    });
  }
}

// ---------------------------------------------------------------------------
// Remote audio. JsSIP negotiates the media but never plays it; without this the
// far end would be silent on every call.
// ---------------------------------------------------------------------------

function audioElement(): HTMLAudioElement | null {
  if (typeof document === 'undefined') return null;
  if (!remoteAudio) {
    remoteAudio = document.createElement('audio');
    remoteAudio.autoplay = true;
    remoteAudio.setAttribute('playsinline', '');
    remoteAudio.setAttribute('aria-hidden', 'true');
    remoteAudio.dataset.softphone = 'remote-audio';
    remoteAudio.hidden = true;
    document.body.appendChild(remoteAudio);
  }
  return remoteAudio;
}

function attachRemoteAudio(stream: MediaStream): void {
  const element = audioElement();
  if (!element) return;
  if ((element as { srcObject?: MediaStream | null }).srcObject === stream) return;
  (element as { srcObject?: MediaStream | null }).srcObject = stream;
  setCall({ remoteAudio: 'starting' });
  void applySpeaker();
  playRemoteAudio();
}

function playRemoteAudio(): void {
  const element = remoteAudio;
  if (!element) return;
  let attempt: Promise<void> | undefined;
  try {
    attempt = element.play();
  } catch {
    attempt = undefined;
  }
  if (!attempt) {
    setCall({ remoteAudio: 'playing' });
    return;
  }
  attempt.then(
    () => {
      if (state.call.state !== 'none') setCall({ remoteAudio: 'playing' });
    },
    () => {
      // Autoplay refused (no recent tap on this page): the UI offers a button.
      if (state.call.state !== 'none') setCall({ remoteAudio: 'blocked' });
    },
  );
}

/** Called from a tap, so the browser lets the audio start. */
export function resumeRemoteAudio(): void {
  playRemoteAudio();
}

function detachRemoteAudio(): void {
  if (!remoteAudio) return;
  try {
    remoteAudio.pause();
  } catch {
    // jsdom and some browsers throw on pause of an element with no source.
  }
  (remoteAudio as { srcObject?: MediaStream | null }).srcObject = null;
}

// ---------------------------------------------------------------------------
// Initialisation
// ---------------------------------------------------------------------------

export interface InitOptions {
  /** Injected in tests; production uses the JsSIP transport. */
  transportFactory?: TransportFactory;
}

let transportFactory: TransportFactory | null = null;

function fail(problem: SoftphoneProblem, link: SoftphoneLinkState, manual = false): void {
  setState({
    starting: false,
    linkState: link,
    error: problem.message,
    problem,
    manualReconnectRequired: manual,
  });
}

/**
 * Brings the device up once per tab. Later calls return the same promise, so a
 * re-rendering page cannot open a second SIP connection.
 */
export function initSoftphone(options: InitOptions = {}): Promise<SoftphoneBootstrapDto | null> {
  if (options.transportFactory) transportFactory = options.transportFactory;
  if (initPromise) return initPromise;
  initPromise = runInit();
  return initPromise;
}

async function runInit(): Promise<SoftphoneBootstrapDto | null> {
  const run = generation;
  const stale = () => run !== generation;
  setState({
    initialized: true,
    starting: true,
    error: null,
    problem: null,
    manualReconnectRequired: false,
  });
  installEnvironmentListeners();

  let bootstrap: SoftphoneBootstrapDto;
  try {
    bootstrap = await softphoneApi.bootstrap();
  } catch (error) {
    if (stale()) return null;
    fail(describeSoftphoneError(error, 'load the softphone'), 'disabled', true);
    return null;
  }
  if (stale()) return null;
  setState({ bootstrap });

  if (!(bootstrap.registrationReady ?? bootstrap.ready)) {
    // Say exactly what is missing. "Not configured" is an operator fact and the
    // operator is the person reading this page.
    setState({
      starting: false,
      linkState: 'disabled',
      diagnosticNote: bootstrap.blockedBy.join(' '),
    });
    return bootstrap;
  }
  // The device can register (and take an echo test) before the account can place a
  // call, e.g. before it owns a number. Register, and keep saying what calling lacks;
  // the dial readiness check keeps the Call button disabled until `ready`.
  if (!bootstrap.ready) setState({ diagnosticNote: bootstrap.blockedBy.join(' ') });

  await requestMicrophone();
  if (stale()) return null;
  if (state.micPermission !== 'granted') {
    setState({ starting: false });
    return bootstrap;
  }

  const deviceId = resolveDeviceId();
  setState({ deviceId });

  try {
    const label = deviceLabel();
    await softphoneApi
      .enrollDevice({
        id: deviceId,
        name: label.name,
        platform: label.platform,
        userAgent: typeof navigator === 'undefined' ? undefined : navigator.userAgent.slice(0, 380),
      })
      .catch(() => undefined);

    const credentials = await softphoneApi.issueCredential(deviceId);
    if (stale()) return null;
    adoptCredentials(credentials);
    setState({ starting: false, linkState: 'connecting', socketState: 'connecting' });
    connect(credentials);
  } catch (error) {
    if (stale()) return null;
    fail(
      describeSoftphoneError(error, 'issue a calling credential'),
      'manual-reconnect-required',
      true,
    );
  }

  return bootstrap;
}

function adoptCredentials(credentials: SoftphoneRegistrationDto): void {
  currentCredentials = credentials;
  setState({ sipUsername: credentials.username, credentialExpiresAt: credentials.expiresAt });
  scheduleCredentialRefresh(credentials.expiresAt);
}

/**
 * Replaces the credential before it lapses. A registration refresh with an
 * expired password would be refused and drop the device to "auth failed" in the
 * middle of a working day. Never interrupts a call: it waits for the call to end.
 */
function scheduleCredentialRefresh(expiresAt: string): void {
  if (credentialTimer) clearTimeout(credentialTimer);
  const expiry = Date.parse(expiresAt);
  if (!Number.isFinite(expiry)) return;
  const delay = Math.max(30_000, expiry - Date.now() - CREDENTIAL_REFRESH_LEAD_MS);
  credentialTimer = setTimeout(() => {
    credentialTimer = null;
    if (activeCall || state.call.state !== 'none') {
      refreshWhenIdle = true;
      return;
    }
    void reconnectSoftphone();
  }, delay);
}

async function loadTransport(credentials: SoftphoneRegistrationDto): Promise<SoftphoneTransport> {
  if (transportFactory) return transportFactory(credentials);
  const { createJssipTransport } = await import('../lib/sip-transport');
  return createJssipTransport({
    credentials: {
      username: credentials.username,
      password: credentials.password,
      realm: credentials.realm,
      wssUrl: credentials.wssUrl,
      expiresAt: credentials.expiresAt,
      registrationExpirySeconds: credentials.registrationExpirySeconds,
    },
    iceServers: credentials.iceServers,
  });
}

function connect(credentials: SoftphoneRegistrationDto): void {
  const run = generation;
  void loadTransport(credentials)
    .then((created) => {
      if (run !== generation) return; // torn down while the SIP library loaded
      transport = created;
      created.on('linkState', (transportLink, detail) => {
        // I2: link state changes never touch call state.
        const link = mapTransportLink(transportLink);
        const axes = axesFor(transportLink);
        setState({
          linkState: state.online ? link : 'network-unavailable',
          linkDetail: detail ?? null,
          ...(axes.socket ? { socketState: axes.socket } : {}),
          ...(axes.registration ? { registrationState: axes.registration } : {}),
        });
        if (link === 'registered') {
          reconnectAttempts = 0;
          // Only the recovery flag is cleared. `error` may describe a refused call,
          // and a later successful re-registration must not erase that explanation
          // before the user has read it.
          setState({ manualReconnectRequired: false });
        }
        if (
          transportLink === 'registration-failed' ||
          transportLink === 'disconnected' ||
          transportLink === 'unregistered'
        ) {
          scheduleReconnect();
        }
      });
      created.on('error', (error) => {
        setState({ error: error.message });
        if (error.code === 'sip_auth_failed') {
          // A rejected credential cannot be retried with the same password.
          setState({
            linkState: 'auth-failed',
            registrationState: 'failed',
            manualReconnectRequired: true,
          });
        }
      });
      created.on('incoming', (incoming) => handleIncoming(incoming));
      created.start();
      setState({ deviceStarted: true });
      startKeepalive();
    })
    .catch((error: unknown) => {
      setState({
        linkState: 'manual-reconnect-required',
        manualReconnectRequired: true,
        error: error instanceof Error ? error.message : 'Could not start the SIP stack.',
      });
    });
}

/**
 * Application-level keepalive for throttled background tabs.
 *
 * The SIP stack maintains the WebSocket, but Chrome and Safari delay timers in hidden
 * tabs, so a registration can lapse without the stack noticing. This re-checks the
 * registration state on a visible-tab cadence and asks for a re-REGISTER when it has
 * dropped — never an INVITE.
 */
function startKeepalive(): void {
  if (keepaliveTimer) return;
  const interval = Math.max(KEEPALIVE_MIN_MS, (currentCredentials?.keepaliveSeconds ?? 20) * 1000);
  keepaliveTimer = setInterval(() => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    if (!transport || !state.online) return;
    if (!transport.isRegistered()) {
      // I3: registration recovery, not call recovery.
      transport.register();
    }
  }, interval);
}

function scheduleReconnect(): void {
  if (reconnectTimer) return;
  if (!state.online) return; // `online` resumes recovery; retrying offline only burns attempts.
  if (reconnectAttempts >= MAX_RECOVERY_ATTEMPTS) {
    setState({
      linkState: 'manual-reconnect-required',
      manualReconnectRequired: true,
      error: 'Could not re-register with the call server. Press Reconnect to try again.',
    });
    return;
  }
  const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_MIN_MS * 2 ** reconnectAttempts);
  reconnectAttempts += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    // Re-register on the existing stack. Never destroy an active call, and never
    // issue an INVITE (I3).
    transport?.register();
  }, delay);
}

/**
 * Recovery after the network or the tab comes back. Only ever re-registers.
 */
function resumeRegistration(): void {
  if (!transport || !state.online) return;
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
  const expiry = currentCredentials ? Date.parse(currentCredentials.expiresAt) : NaN;
  if (Number.isFinite(expiry) && expiry - Date.now() < CREDENTIAL_REFRESH_LEAD_MS && !activeCall) {
    // The tab slept through the refresh: replace the credential instead of
    // re-registering with one that is about to be refused.
    void reconnectSoftphone();
    return;
  }
  if (!transport.isRegistered()) transport.register();
}

function installEnvironmentListeners(): void {
  if (removeEnvironmentListeners || typeof window === 'undefined') return;
  const onOffline = () => {
    setState({ online: false, linkState: 'network-unavailable' });
  };
  const onOnline = () => {
    reconnectAttempts = 0;
    setState({
      online: true,
      linkState: transport?.isRegistered()
        ? 'registered'
        : transport
          ? 'reconnecting'
          : state.linkState,
    });
    resumeRegistration();
  };
  const onVisible = () => {
    if (document.visibilityState === 'visible') resumeRegistration();
  };
  const onPageShow = () => resumeRegistration();
  const onDeviceChange = () => void refreshAudioDevices();
  window.addEventListener('offline', onOffline);
  window.addEventListener('online', onOnline);
  window.addEventListener('pageshow', onPageShow);
  document.addEventListener('visibilitychange', onVisible);
  navigator.mediaDevices?.addEventListener?.('devicechange', onDeviceChange);
  removeEnvironmentListeners = () => {
    window.removeEventListener('offline', onOffline);
    window.removeEventListener('online', onOnline);
    window.removeEventListener('pageshow', onPageShow);
    document.removeEventListener('visibilitychange', onVisible);
    navigator.mediaDevices?.removeEventListener?.('devicechange', onDeviceChange);
  };
}

/**
 * Manual recovery. Re-issues the credential, which also rotates the password, then
 * rebuilds the stack. It does not place a call and does not end one: an active call
 * keeps its controls until the server says it ended (I4).
 *
 * When the device never got that far (the server was unreachable, the microphone
 * was blocked) it starts again from the beginning instead.
 */
export async function reconnectSoftphone(): Promise<void> {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  reconnectAttempts = 0;
  refreshWhenIdle = false;

  if (!state.bootstrap?.ready || state.micPermission !== 'granted' || !state.deviceId) {
    if (!activeCall) {
      transport?.stop();
      transport = null;
    }
    initPromise = null;
    await initSoftphone();
    return;
  }

  setState({
    manualReconnectRequired: false,
    error: null,
    problem: null,
    starting: true,
    linkState: 'connecting',
  });

  const run = generation;
  try {
    const credentials = await softphoneApi.issueCredential(state.deviceId);
    if (run !== generation) return;
    adoptCredentials(credentials);
    setState({ starting: false });
    // Only now is the old stack replaced; replacing it first would drop an active
    // call's signalling for no gain.
    if (!activeCall) {
      transport?.stop();
      transport = null;
      setState({ deviceStarted: false });
    }
    connect(credentials);
  } catch (error) {
    fail(
      describeSoftphoneError(error, 'issue a calling credential'),
      'manual-reconnect-required',
      true,
    );
  }
}

/** Disconnects this tab's device: unregisters, closes the socket, releases audio. */
export function teardownSoftphone(): void {
  generation += 1;
  clearTimers();
  stopRingback();
  activeCall?.terminate();
  activeCall = null;
  transport?.stop();
  transport = null;
  currentCredentials = null;
  initPromise = null;
  placingCall = false;
  releaseWhenIdle = false;
  refreshWhenIdle = false;
  removeEnvironmentListeners?.();
  removeEnvironmentListeners = null;
  detachRemoteAudio();
  remoteAudio?.remove();
  remoteAudio = null;
  // The remembered audio devices and the permission survive a disconnect.
  state = {
    ...initialState(),
    micPermission: state.micPermission === 'granted' ? 'granted' : 'unknown',
    audioInputs: state.audioInputs,
    audioOutputs: state.audioOutputs,
  };
  emit();
}

/**
 * The portal is leaving the screen. With no call, the device is released at once,
 * so a tab showing the console does not keep a registration that nothing can
 * answer. A call in progress is never cut: the device is released when it ends.
 */
export function releaseSoftphone(): void {
  if (activeCall || state.call.state !== 'none' || placingCall) {
    releaseWhenIdle = true;
    return;
  }
  teardownSoftphone();
}

// ---------------------------------------------------------------------------
// Incoming calls
// ---------------------------------------------------------------------------

function handleIncoming(incoming: RemoteCall): void {
  if (activeCall || placingCall) {
    // Already on a call: reject rather than creating a second, unmanaged call.
    incoming.reject(486);
    setState({
      diagnosticNote: 'A second incoming call was rejected because a call is already in progress.',
    });
    return;
  }
  if (outcomeTimer) {
    clearTimeout(outcomeTimer);
    outcomeTimer = null;
  }
  activeCall = incoming;
  setCall({
    ...IDLE_CALL,
    providerCallId: incoming.id,
    direction: 'INBOUND',
    state: 'ringing',
    remoteNumber: incoming.remoteIdentity ? `+${incoming.remoteIdentity}` : null,
    startedAt: Date.now(),
  });
  attachCallListeners(incoming);
}

function attachCallListeners(call: RemoteCall): void {
  call.on((event: RemoteCallEvent) => {
    switch (event.type) {
      case 'progress':
        // I6: progress is ringing, never answered.
        if (state.call.state === 'calling' || state.call.state === 'preparing') {
          setCall({ state: 'ringing' });
          startRingback();
        }
        break;
      case 'accepted':
        setCall({ state: 'connecting' });
        break;
      case 'confirmed': {
        // Only a confirmation sets the answer and starts the clock.
        stopRingback();
        setCall({ state: 'answered', answeredAt: Date.now() });
        // The track event normally arrived first; this covers a browser that
        // fired it before anyone was listening.
        const remote = call.streams().remote;
        if (remote && state.call.remoteAudio === 'none') attachRemoteAudio(remote);
        break;
      }
      case 'remote-stream':
        attachRemoteAudio(event.stream);
        break;
      case 'hold':
        setCall({ state: 'held', isHeld: true });
        break;
      case 'unhold':
        setCall({ state: 'answered', isHeld: false });
        break;
      case 'ended':
        terminateLocally(event.cause, 'completed');
        break;
      case 'failed':
        terminateLocally(event.cause, 'failed', event.statusCode);
        break;
      default:
        break;
    }
  });
}

/**
 * The single place a call reaches a terminal state. Ringback stops here, and the
 * call is released, so no path can leave a ringback running or a call marked active.
 */
function terminateLocally(
  cause: string,
  outcome: 'completed' | 'failed',
  statusCode?: number,
): void {
  stopRingback();
  detachRemoteAudio();
  activeCall = null;
  const mapped = mapTerminalState(cause, statusCode, outcome);
  showOutcome(mapped.state, mapped.notice);
}

/** Shows how a call ended, then returns the dialer to idle. */
function showOutcome(outcome: SoftphoneCallState, notice: string): void {
  if (hangupTimer) {
    clearTimeout(hangupTimer);
    hangupTimer = null;
  }
  setCall({ state: outcome, notice, remoteAudio: 'none' });

  if (releaseWhenIdle) {
    teardownSoftphone();
    return;
  }

  // Whatever the outcome, the controls are released; the call is over on the server.
  if (outcomeTimer) clearTimeout(outcomeTimer);
  outcomeTimer = setTimeout(() => {
    outcomeTimer = null;
    if (state.call.state === outcome) setCall({ ...IDLE_CALL });
    if (refreshWhenIdle) void reconnectSoftphone();
  }, CALL_OUTCOME_VISIBLE_MS);
}

export function mapTerminalState(
  cause: string,
  statusCode: number | undefined,
  outcome: 'completed' | 'failed',
): { state: SoftphoneCallState; notice: string } {
  const bySip: Record<number, { state: SoftphoneCallState; notice: string }> = {
    403: {
      state: 'failed',
      notice: 'The carrier refused the call. Check that the caller ID is owned by the account.',
    },
    404: { state: 'failed', notice: 'That number does not exist.' },
    408: { state: 'no-answer', notice: 'The destination did not answer in time.' },
    480: { state: 'no-answer', notice: 'The destination is temporarily unavailable.' },
    486: { state: 'busy', notice: 'The line is busy.' },
    488: {
      state: 'failed',
      notice: 'No common audio codec with the carrier. Nothing was said on this call.',
    },
    503: { state: 'failed', notice: 'The carrier is temporarily unavailable. Try again shortly.' },
    603: { state: 'declined', notice: 'The destination declined the call.' },
  };
  if (statusCode && bySip[statusCode]) return bySip[statusCode]!;

  // JsSIP's own causes, for failures that never produced a SIP response.
  const normalized = cause.toLowerCase();
  if (normalized.includes('busy')) return { state: 'busy', notice: 'The line was busy.' };
  if (normalized.includes('cancel'))
    return { state: 'canceled', notice: 'The call was cancelled.' };
  if (normalized.includes('reject')) return { state: 'declined', notice: 'The call was declined.' };
  if (normalized.includes('no answer'))
    return { state: 'no-answer', notice: 'The destination did not answer.' };
  if (normalized.includes('unavailable'))
    return { state: 'no-answer', notice: 'The destination is unavailable right now.' };
  if (normalized.includes('not found'))
    return { state: 'failed', notice: 'That number does not exist.' };
  if (normalized.includes('connection error'))
    return {
      state: 'failed',
      notice: 'The connection to the call server was lost before the call connected.',
    };
  if (normalized.includes('request timeout'))
    return { state: 'failed', notice: 'The call server did not respond in time.' };
  if (normalized.includes('user denied media access'))
    return { state: 'failed', notice: 'The microphone could not be used for this call.' };
  if (normalized.includes('rtp timeout'))
    return { state: 'failed', notice: 'Audio stopped arriving, so the call was ended.' };
  if (normalized.includes('authentication error'))
    return {
      state: 'failed',
      notice: 'The call server rejected this device’s credential. Press Reconnect.',
    };
  if (outcome === 'failed') {
    return {
      state: 'failed',
      notice: 'The call did not connect. The call server reported no further detail.',
    };
  }
  return { state: 'completed', notice: 'Call ended.' };
}

// ---------------------------------------------------------------------------
// Controls
// ---------------------------------------------------------------------------

export interface MakeCallInput {
  phoneNumberId: string;
  destination: string;
  recordCall?: boolean;
}

/**
 * Places one outbound call. This is the ONLY place an INVITE is issued (I3).
 *
 * Order matters: refuse duplicates first (synchronously, before any await), then
 * check the device is genuinely registered, then the microphone, then ask the
 * server to authorize the call, and only then send the INVITE.
 */
export async function makeSoftphoneCall(input: MakeCallInput): Promise<void> {
  if (placingCall || activeCall || !['none', ...TERMINAL_STATES].includes(state.call.state)) {
    // A second click, or Enter pressed twice: the first call is already on its way.
    return;
  }
  if (!transport || state.linkState !== 'registered' || !transport.isRegistered()) {
    setState({ error: 'This device is not registered with the call server yet.' });
    return;
  }
  const deviceId = state.deviceId;
  if (!deviceId) {
    setState({ error: 'This device is not enrolled.' });
    return;
  }

  placingCall = true;
  try {
    if (outcomeTimer) {
      clearTimeout(outcomeTimer);
      outcomeTimer = null;
    }
    setCall({ ...IDLE_CALL, state: 'preparing', remoteNumber: input.destination });
    setState({ error: null, problem: null });

    if (state.micPermission !== 'granted') {
      await requestMicrophone();
      if (state.call.state !== 'preparing') return; // cancelled meanwhile
      // Re-read: the prompt above changed the store.
      if (getState().micPermission !== ('granted' as SoftphoneMicPermission)) {
        showOutcome('failed', state.micError ?? 'No microphone is available.');
        return;
      }
    }

    let prepared: SoftphoneOutboundPreparationDto;
    try {
      prepared = await softphoneApi.prepareOutbound({
        phoneNumberId: input.phoneNumberId,
        destinationNumber: input.destination,
        recordCall: input.recordCall,
        deviceId,
      });
    } catch (error) {
      if (state.call.state !== 'preparing') return; // cancelled meanwhile
      const problem = describeSoftphoneError(error, 'authorize the call');
      setState({ problem });
      showOutcome('failed', problem.message);
      return;
    }

    // The user pressed Cancel while the server was authorizing: no INVITE.
    if (state.call.state !== 'preparing') return;

    if (!transport || !transport.isRegistered()) {
      showOutcome(
        'failed',
        'The device lost its registration before the call started. Press Reconnect.',
      );
      return;
    }

    setCall({
      state: 'calling',
      direction: 'OUTBOUND',
      remoteNumber: prepared.destinationE164,
      startedAt: Date.now(),
    });
    startRingback();

    try {
      const call = await transport.call(prepared.requestUri, {
        microphoneId: state.selectedInputId,
        intentId: prepared.intentId,
      });
      activeCall = call;
      setCall({ providerCallId: call.id });
      attachCallListeners(call);
    } catch (error) {
      stopRingback();
      activeCall = null;
      showOutcome(
        'failed',
        error instanceof Error ? error.message : 'The call could not be placed.',
      );
    }
  } finally {
    placingCall = false;
  }
}

const TERMINAL_STATES: SoftphoneCallState[] = [
  'completed',
  'failed',
  'busy',
  'no-answer',
  'canceled',
  'declined',
];

export function answerSoftphoneCall(): void {
  if (!activeCall || state.call.direction !== 'INBOUND') return;
  stopRingback();
  setCall({ state: 'connecting' });
  activeCall.accept({ microphoneId: state.selectedInputId });
}

export function declineSoftphoneCall(): void {
  if (!activeCall) return;
  stopRingback();
  // 486 tells the media server "busy here", so the caller keeps ringing other
  // devices instead of being sent to voicemail by this one.
  activeCall.reject(486);
  activeCall = null;
  setCall({ ...IDLE_CALL, state: 'declined', notice: 'You declined this call.' });
}

export function hangupSoftphoneCall(): void {
  stopRingback();
  if (!activeCall) {
    // Nothing reached the call server yet (still authorizing): there is no SIP
    // session to end, so the cancellation is final here and no INVITE follows.
    if (state.call.state === 'preparing' || state.call.state === 'calling') {
      showOutcome('canceled', 'Call cancelled before it was placed.');
    }
    return;
  }
  const call = activeCall;
  activeCall = null;
  setCall({ state: 'ending' });
  call.terminate();
  // The stack confirms a hang-up with an `ended`/`failed` event. If the socket is
  // down that confirmation can never come, so release the call here rather than
  // leaving the dialer locked on "Ending".
  if (hangupTimer) clearTimeout(hangupTimer);
  hangupTimer = setTimeout(() => {
    hangupTimer = null;
    if (state.call.state === 'ending') {
      detachRemoteAudio();
      showOutcome(
        'completed',
        'Hung up. The call server did not confirm it, so the call was released on this device.',
      );
    }
  }, HANGUP_CONFIRM_MS);
}

export function toggleSoftphoneMute(): void {
  if (!activeCall) return;
  const muted = !state.call.isMuted;
  activeCall.mute(muted);
  setCall({ isMuted: muted });
}

export function toggleSoftphoneHold(): void {
  if (!activeCall) return;
  const held = !state.call.isHeld;
  if (held) activeCall.hold();
  else activeCall.unhold();
  setCall({ isHeld: held, state: held ? 'held' : 'answered' });
}

export function sendSoftphoneDtmf(digits: string): void {
  if (!activeCall || state.call.state !== 'answered') return;
  if (!/^[0-9*#]$/.test(digits)) return;
  activeCall.sendDtmf(digits);
  setCall({ dtmfSent: `${state.call.dtmfSent}${digits}`.slice(-32) });
}

// ---------------------------------------------------------------------------
// React binding
// ---------------------------------------------------------------------------

export interface UseSoftphoneDevice extends SoftphoneRuntimeState {
  init: () => Promise<SoftphoneBootstrapDto | null>;
  reconnect: () => Promise<void>;
  teardown: () => void;
  release: () => void;
  makeCall: (input: MakeCallInput) => Promise<void>;
  answer: () => void;
  decline: () => void;
  hangup: () => void;
  toggleMute: () => void;
  toggleHold: () => void;
  sendDtmf: (digits: string) => void;
  selectMicrophone: (id: string | null) => Promise<void>;
  selectSpeaker: (id: string | null) => Promise<void>;
  resumeAudio: () => void;
}

export function useSoftphoneDevice(): UseSoftphoneDevice {
  const [snapshot, setSnapshot] = useState<SoftphoneRuntimeState>(getState);

  useEffect(() => {
    // Re-read on mount: the store may already hold state from another mounted page.
    setSnapshot(getState());
    return subscribe(() => setSnapshot(getState()));
  }, []);

  const init = useCallback(() => initSoftphone(), []);

  return {
    ...snapshot,
    init,
    reconnect: reconnectSoftphone,
    teardown: teardownSoftphone,
    release: releaseSoftphone,
    makeCall: makeSoftphoneCall,
    answer: answerSoftphoneCall,
    decline: declineSoftphoneCall,
    hangup: hangupSoftphoneCall,
    toggleMute: toggleSoftphoneMute,
    toggleHold: toggleSoftphoneHold,
    sendDtmf: sendSoftphoneDtmf,
    selectMicrophone,
    selectSpeaker,
    resumeAudio: resumeRemoteAudio,
  };
}
