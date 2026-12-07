import type {
  SoftphoneBootstrapDto,
  SoftphoneCallState,
  SoftphoneLinkState,
  SoftphoneOutboundPreparationDto,
  SoftphoneRegistrationDto,
} from '@pstn-twilio/shared';
import { useCallback, useEffect, useState } from 'react';

import { startRingback, stopRingback } from '../lib/ringback';
import type {
  RemoteCall,
  RemoteCallEvent,
  SoftphoneTransport,
  TransportLinkState,
} from '../lib/sip-transport';
import { softphoneApi } from '../lib/softphone-api';

/**
 * The softphone device runtime.
 *
 * One module-level store with subscribers, mirroring the *shape* of
 * `apps/web/src/hooks/use-voice-device.tsx` and none of its Twilio-specific logic.
 *
 * The invariants below are the whole point of this file. Each has a test in
 * `use-softphone-device.test.tsx`.
 *
 *   I1. The call timer only advances in `answered`, and `answeredAt` is set from the
 *       SIP confirmation, never from placing the call.
 *   I2. Link state and call state are independent. A registration failure during a
 *       call does not change what the call is doing.
 *   I3. Exactly one code path issues an INVITE, and it is reachable only from an
 *       explicit user action. A reconnect never redials.
 *   I4. A call reaches a terminal state only on a SIP event or an explicit local
 *       give-up — never on a timer.
 *   I5. Exactly one ringback generator, started on `calling`/`ringing` and stopped on
 *       every terminal transition.
 *   I6. `answered` requires a confirmation; progress/183 is `ringing`.
 */

export type TransportFactory = (credentials: SoftphoneRegistrationDto) => SoftphoneTransport;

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
}

export interface SoftphoneRuntimeState {
  initialized: boolean;
  linkState: SoftphoneLinkState;
  linkDetail: string | null;
  sipUsername: string | null;
  credentialExpiresAt: string | null;
  deviceId: string | null;
  micPermission: 'unknown' | 'granted' | 'denied' | 'prompt';
  micError: string | null;
  /** Populated once bootstrap + credential issuance succeed. */
  bootstrap: SoftphoneBootstrapDto | null;
  call: SoftphoneActiveCall;
  error: string | null;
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
};

const INITIAL: SoftphoneRuntimeState = {
  initialized: false,
  linkState: 'idle',
  linkDetail: null,
  sipUsername: null,
  credentialExpiresAt: null,
  deviceId: null,
  micPermission: 'unknown',
  micError: null,
  bootstrap: null,
  call: IDLE_CALL,
  error: null,
  manualReconnectRequired: false,
  diagnosticNote: null,
};

// ---------------------------------------------------------------------------
// Bounded recovery. Same standards as the Twilio runtime, different constants
// because the failure modes differ: SIP registration has an explicit expiry, so
// waiting longer is safe, but a stuck stack must still end in a manual action.
// ---------------------------------------------------------------------------

export const RECONNECT_MIN_MS = 1_000;
export const RECONNECT_MAX_MS = 15_000;
export const MAX_RECOVERY_ATTEMPTS = 5;
export const KEEPALIVE_MIN_MS = 10_000;

let state: SoftphoneRuntimeState = INITIAL;
const subscribers = new Set<() => void>();
let transport: SoftphoneTransport | null = null;
let activeCall: RemoteCall | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
let reconnectAttempts = 0;
let currentCredentials: SoftphoneRegistrationDto | null = null;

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

/** For tests only: tears everything down and restores the initial state. */
export function resetSoftphoneRuntimeForTests(): void {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  if (keepaliveTimer) clearInterval(keepaliveTimer);
  reconnectTimer = null;
  keepaliveTimer = null;
  reconnectAttempts = 0;
  transport?.stop();
  transport = null;
  activeCall = null;
  currentCredentials = null;
  state = INITIAL;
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
// Initialisation
// ---------------------------------------------------------------------------

export interface InitOptions {
  /** Injected in tests; production uses the JsSIP transport. */
  transportFactory?: TransportFactory;
}

let transportFactory: TransportFactory | null = null;

async function requestMicrophone(): Promise<void> {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
    setState({ micPermission: 'denied', micError: 'This browser cannot capture audio.' });
    return;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    for (const track of stream.getTracks()) track.stop();
    setState({ micPermission: 'granted', micError: null });
  } catch (error) {
    setState({
      micPermission: 'denied',
      micError:
        error instanceof Error
          ? `Microphone unavailable: ${error.message}`
          : 'Microphone permission was refused.',
      // Media is not a link problem, but calling is impossible, so the link state
      // says so plainly instead of claiming to be connected.
      linkState: 'media-unavailable',
    });
  }
}

export async function initSoftphone(
  options: InitOptions = {},
): Promise<SoftphoneBootstrapDto | null> {
  if (options.transportFactory) transportFactory = options.transportFactory;
  setState({ initialized: true, error: null, manualReconnectRequired: false });

  let bootstrap: SoftphoneBootstrapDto;
  try {
    bootstrap = await softphoneApi.bootstrap();
  } catch (error) {
    setState({
      linkState: 'disabled',
      error: error instanceof Error ? error.message : 'Could not load the softphone.',
    });
    return null;
  }
  setState({ bootstrap });

  if (!bootstrap.ready) {
    // Say exactly what is missing. "Not configured" is an operator fact and the
    // operator is the person reading this page.
    setState({
      linkState: 'disabled',
      diagnosticNote: bootstrap.blockedBy.join(' '),
    });
    return bootstrap;
  }

  await requestMicrophone();
  if (state.micPermission === 'denied') return bootstrap;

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
    currentCredentials = credentials;
    setState({
      sipUsername: credentials.username,
      credentialExpiresAt: credentials.expiresAt,
      linkState: 'connecting',
    });
    connect(credentials);
  } catch (error) {
    setState({
      linkState: 'manual-reconnect-required',
      error:
        error instanceof Error
          ? error.message
          : 'Could not obtain a calling credential for this device.',
    });
  }

  return bootstrap;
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
  void loadTransport(credentials)
    .then((created) => {
      transport = created;
      created.on('linkState', (transportLink, detail) => {
        // I2: link state changes never touch call state.
        const link = mapTransportLink(transportLink);
        setState({ linkState: link, linkDetail: detail ?? null });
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
          setState({ linkState: 'auth-failed', manualReconnectRequired: true });
        }
      });
      created.on('incoming', (incoming) => handleIncoming(incoming));
      created.start();
      startKeepalive();
    })
    .catch((error: unknown) => {
      setState({
        linkState: 'manual-reconnect-required',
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
  const seconds = state.bootstrap?.registration ? undefined : undefined;
  void seconds;
  const interval = Math.max(KEEPALIVE_MIN_MS, (currentCredentials?.keepaliveSeconds ?? 20) * 1000);
  keepaliveTimer = setInterval(() => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    if (!transport) return;
    if (!transport.isRegistered()) {
      // I3: registration recovery, not call recovery.
      transport.register();
    }
  }, interval);
}

function scheduleReconnect(): void {
  if (reconnectTimer) return;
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
 * Manual recovery. Re-issues the credential, which also rotates the password, then
 * rebuilds the stack. It does not place a call and does not end one: an active call
 * keeps its controls until the server says it ended (I4).
 */
export async function reconnectSoftphone(): Promise<void> {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  reconnectAttempts = 0;
  setState({ manualReconnectRequired: false, error: null, linkState: 'connecting' });

  const deviceId = state.deviceId ?? resolveDeviceId();
  setState({ deviceId });

  try {
    const credentials = await softphoneApi.issueCredential(deviceId);
    currentCredentials = credentials;
    setState({
      sipUsername: credentials.username,
      credentialExpiresAt: credentials.expiresAt,
    });
    // Only now is the old stack replaced; replacing it first would drop an active
    // call's signalling for no gain.
    if (!activeCall) {
      transport?.stop();
      transport = null;
    }
    connect(credentials);
  } catch (error) {
    setState({
      linkState: 'manual-reconnect-required',
      manualReconnectRequired: true,
      error: error instanceof Error ? error.message : 'Could not reconnect.',
    });
  }
}

export function teardownSoftphone(): void {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  if (keepaliveTimer) clearInterval(keepaliveTimer);
  reconnectTimer = null;
  keepaliveTimer = null;
  stopRingback();
  activeCall?.terminate();
  activeCall = null;
  transport?.stop();
  transport = null;
  currentCredentials = null;
  state = { ...INITIAL, initialized: true };
  emit();
}

// ---------------------------------------------------------------------------
// Incoming calls
// ---------------------------------------------------------------------------

function handleIncoming(incoming: RemoteCall): void {
  if (activeCall) {
    // Already on a call: reject rather than creating a second, unmanaged call.
    incoming.reject(486);
    setState({
      diagnosticNote: 'A second incoming call was rejected because a call is already in progress.',
    });
    return;
  }
  activeCall = incoming;
  setCall({
    callId: null,
    providerCallId: incoming.id,
    direction: 'INBOUND',
    state: 'ringing',
    remoteNumber: incoming.remoteIdentity ? `+${incoming.remoteIdentity}` : null,
    startedAt: Date.now(),
    answeredAt: null,
    isMuted: false,
    isHeld: false,
    notice: null,
  });
  attachCallListeners(incoming, 'INBOUND');
}

function attachCallListeners(call: RemoteCall, direction: 'INBOUND' | 'OUTBOUND'): void {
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
      case 'confirmed':
        // Only a confirmation sets the answer and starts the clock.
        stopRingback();
        setCall({ state: 'answered', answeredAt: Date.now() });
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
    void direction;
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
  activeCall = null;

  const mapped = mapTerminalState(cause, statusCode, outcome);
  setCall({
    state: mapped.state,
    notice: mapped.notice,
    answeredAt: state.call.answeredAt,
  });

  // Whatever the outcome, the controls are released; the call is over on the server.
  setTimeout(() => {
    if (state.call.state === mapped.state) setCall({ ...IDLE_CALL });
  }, 4_000);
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

  const normalized = cause.toLowerCase();
  if (normalized.includes('busy')) return { state: 'busy', notice: 'The line was busy.' };
  if (normalized.includes('cancel'))
    return { state: 'canceled', notice: 'The call was cancelled.' };
  if (normalized.includes('reject')) return { state: 'declined', notice: 'The call was declined.' };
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
 */
export async function makeSoftphoneCall(input: MakeCallInput): Promise<void> {
  if (activeCall) {
    setState({ error: 'A call is already in progress.' });
    return;
  }
  if (!transport || state.linkState !== 'registered') {
    setState({ error: 'This device is not registered with the call server yet.' });
    return;
  }
  const deviceId = state.deviceId;
  if (!deviceId) {
    setState({ error: 'This device is not enrolled.' });
    return;
  }

  setCall({ ...IDLE_CALL, state: 'preparing' });
  setState({ error: null });

  let prepared: SoftphoneOutboundPreparationDto;
  try {
    prepared = await softphoneApi.prepareOutbound({
      phoneNumberId: input.phoneNumberId,
      destinationNumber: input.destination,
      recordCall: input.recordCall,
      deviceId,
    });
  } catch (error) {
    setCall({
      ...IDLE_CALL,
      state: 'failed',
      notice: error instanceof Error ? error.message : 'The call was refused.',
    });
    return;
  }

  setCall({ state: 'calling', direction: 'OUTBOUND', remoteNumber: prepared.destinationE164 });
  startRingback();

  try {
    const call = await transport.call(prepared.requestUri);
    activeCall = call;
    setCall({ providerCallId: call.id });
    attachCallListeners(call, 'OUTBOUND');
  } catch (error) {
    stopRingback();
    activeCall = null;
    setCall({
      state: 'failed',
      notice: error instanceof Error ? error.message : 'The call could not be placed.',
    });
  }
}

export function answerSoftphoneCall(): void {
  if (!activeCall || state.call.direction !== 'INBOUND') return;
  stopRingback();
  setCall({ state: 'connecting' });
  activeCall.accept();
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
  activeCall?.terminate();
  activeCall = null;
  setCall({ state: 'ending' });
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
  if (!activeCall) return;
  if (!/^[0-9*#]$/.test(digits)) return;
  activeCall.sendDtmf(digits);
}

// ---------------------------------------------------------------------------
// React binding
// ---------------------------------------------------------------------------

export interface UseSoftphoneDevice extends SoftphoneRuntimeState {
  init: () => Promise<SoftphoneBootstrapDto | null>;
  reconnect: () => Promise<void>;
  teardown: () => void;
  makeCall: (input: MakeCallInput) => Promise<void>;
  answer: () => void;
  decline: () => void;
  hangup: () => void;
  toggleMute: () => void;
  toggleHold: () => void;
  sendDtmf: (digits: string) => void;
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
    makeCall: makeSoftphoneCall,
    answer: answerSoftphoneCall,
    decline: declineSoftphoneCall,
    hangup: hangupSoftphoneCall,
    toggleMute: toggleSoftphoneMute,
    toggleHold: toggleSoftphoneHold,
    sendDtmf: sendSoftphoneDtmf,
  };
}
