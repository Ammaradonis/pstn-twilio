import {
  checkSignalwireDestination,
  describeSignalwireOutcome,
  type SignalwireBootstrapDto,
  type SignalwireCallDto,
  type SignalwireDeviceCallEvent,
  type SignalwireDeviceConfigDto,
  type SignalwireMediaSummary,
} from '@pstn-twilio/shared';
import { create } from 'zustand';

import { SignalwireApiError, signalwireErrorText, swApi } from '../lib/sw-api';
import {
  signalwireDeviceId,
  signalwireDeviceName,
  resetSignalwireDeviceId,
} from '../lib/sw-device-id';
import { hasSignalwireRtp, summarizeSignalwireMedia } from '../lib/sw-media-stats';
import { startSignalwireRingback, stopSignalwireRingback } from '../lib/sw-ringback';
import { createSwTransport, type SwCall, type SwLinkState, type SwTransport } from '../lib/sw-sip';

import { swMicrophoneForCall } from './use-sw-microphone';

/**
 * The SignalWire phone runtime. One per tab, held in a module-level store so moving
 * between portal pages never drops a call.
 *
 * Honesty rules the UI depends on:
 *   - `link === 'registered'` only after the call server answered REGISTER with 200;
 *   - a call is `active` only on a real SIP 200 OK; 183 early media is `early_media`;
 *   - the outcome shown after a call is re-read from the API (the switch's CDR is the
 *     authority), and says "unconfirmed" until it arrives.
 */

export type SwPhase = 'idle' | 'loading' | 'unavailable' | 'blocked' | 'starting' | 'ready';
export type SwCallState =
  | 'none'
  | 'preparing'
  | 'calling'
  | 'ringing'
  | 'early_media'
  | 'active'
  | 'held'
  | 'ended'
  | 'failed';

export interface SwCallView {
  state: SwCallState;
  kind: 'pstn' | 'echo';
  destination: string | null;
  intentId: string | null;
  answeredAt: number | null;
  muted: boolean;
  held: boolean;
  notice: string | null;
  /** The server's record once it is known. */
  record: SignalwireCallDto | null;
}

const NO_CALL: SwCallView = {
  state: 'none',
  kind: 'pstn',
  destination: null,
  intentId: null,
  answeredAt: null,
  muted: false,
  held: false,
  notice: null,
  record: null,
};

interface SwPhoneStore {
  phase: SwPhase;
  error: string | null;
  bootstrap: SignalwireBootstrapDto | null;
  deviceId: string | null;
  link: SwLinkState;
  linkDetail: string | null;
  lastRegisteredAt: number | null;
  credentialExpiresAt: string | null;
  call: SwCallView;
  log: string[];
}

export const useSwPhone = create<SwPhoneStore>(() => ({
  phase: 'idle',
  error: null,
  bootstrap: null,
  deviceId: null,
  link: 'idle',
  linkDetail: null,
  lastRegisteredAt: null,
  credentialExpiresAt: null,
  call: NO_CALL,
  log: [],
}));

const set = useSwPhone.setState;
const get = useSwPhone.getState;

type TransportFactory = typeof createSwTransport;
let transportFactory: TransportFactory = createSwTransport;
/** Tests replace the JsSIP transport with a fake. */
export function setSwTransportFactoryForTests(factory: TransportFactory | null): void {
  transportFactory = factory ?? createSwTransport;
}

let transport: SwTransport | null = null;
let activeCall: SwCall | null = null;
let reportSeq = 0;
let refreshTimer: ReturnType<typeof setTimeout> | null = null;
let iceTimer: ReturnType<typeof setTimeout> | null = null;
let starting: Promise<void> | null = null;
/**
 * Bumped by every init and release. An async start that resumes after a newer init or a
 * release (React StrictMode mounts twice; a user can leave and come back mid-start) stops
 * instead of creating a second transport whose credential would revoke the live one.
 */
let generation = 0;
let remoteAudio: HTMLAudioElement | null = null;
let pendingCredentialRefresh = false;
/**
 * Media statistics are sampled WHILE the call is up: JsSIP closes the RTCPeerConnection
 * before it reports the end of a call, and a closed connection has no RTP statistics left
 * (every call before 2026-12-08 21:00 UTC reported an all-null summary). The last sample
 * with real counters is what the end-of-call report carries.
 */
const MEDIA_SAMPLE_MS = 4000;
let mediaTimer: ReturnType<typeof setInterval> | null = null;
let lastMedia: SignalwireMediaSummary | null = null;

function startMediaSampling(call: SwCall): void {
  stopMediaSampling();
  lastMedia = null;
  mediaTimer = setInterval(() => {
    void summarizeSignalwireMedia(call.peerConnection()).then((media) => {
      if (activeCall === call && media && hasSignalwireRtp(media)) lastMedia = media;
    });
  }, MEDIA_SAMPLE_MS);
}

function stopMediaSampling(): void {
  if (mediaTimer) clearInterval(mediaTimer);
  mediaTimer = null;
}

function note(message: string): void {
  const line = `${new Date().toLocaleTimeString()} ${message}`;
  set((state) => ({ log: [...state.log.slice(-79), line] }));
}

function setCall(patch: Partial<SwCallView>): void {
  set((state) => ({ call: { ...state.call, ...patch } }));
}

function audioElement(): HTMLAudioElement | null {
  if (typeof document === 'undefined') return null;
  if (!remoteAudio) {
    remoteAudio = document.createElement('audio');
    remoteAudio.autoplay = true;
    remoteAudio.setAttribute('playsinline', '');
    remoteAudio.dataset.signalwire = 'remote-audio';
    document.body.appendChild(remoteAudio);
  }
  return remoteAudio;
}

async function report(
  event: SignalwireDeviceCallEvent,
  extra: { sipCode?: number; reason?: string; media?: SignalwireMediaSummary } = {},
) {
  const { call, deviceId } = get();
  if (!call.intentId || !deviceId) return;
  reportSeq += 1;
  try {
    await swApi.report({ intentId: call.intentId, deviceId, event, seq: reportSeq, ...extra });
  } catch (error) {
    // A lost report is reconciled by the switch's CDR; it is logged, never shown as fatal.
    note(`report ${event} not delivered: ${signalwireErrorText(error)}`);
  }
}

let lastReportedLink: string | null = null;
function reportLink(state: SwLinkState, detail?: string): void {
  const { deviceId } = get();
  if (!deviceId || state === lastReportedLink) return;
  lastReportedLink = state;
  void swApi.reportDevice({ deviceId, linkState: state, detail }).catch(() => undefined);
}

async function freshDeviceConfig(): Promise<SignalwireDeviceConfigDto> {
  const config = await swApi.deviceConfig();
  if (iceTimer) clearTimeout(iceTimer);
  if (config.iceServersExpireAt) {
    const wait = new Date(config.iceServersExpireAt).getTime() - Date.now() - 5 * 60_000;
    iceTimer = setTimeout(
      () => {
        void freshDeviceConfig()
          .then((next) => transport?.setIceServers(next.iceServers))
          .catch((error) => note(`TURN refresh failed: ${signalwireErrorText(error)}`));
      },
      Math.max(60_000, wait),
    );
  }
  return config;
}

async function enroll(): Promise<string> {
  let id = signalwireDeviceId();
  const body = () => ({
    id,
    name: signalwireDeviceName(),
    platform: navigator.platform || undefined,
    userAgent: navigator.userAgent,
  });
  try {
    await swApi.enrollDevice(body());
  } catch (error) {
    // A revoked or foreign id: start over with a new one, once.
    if (
      error instanceof SignalwireApiError &&
      (error.status === 403 || error.status === 409) &&
      !/devices\. Revoke/.test(error.message)
    ) {
      id = resetSignalwireDeviceId();
      await swApi.enrollDevice(body());
    } else {
      throw error;
    }
  }
  return id;
}

async function startSip(gen = generation): Promise<void> {
  const deviceId = get().deviceId;
  if (!deviceId) return;
  const [config, credentials] = await Promise.all([
    freshDeviceConfig(),
    swApi.credentials(deviceId),
  ]);
  // Released or restarted while waiting: starting now would run a second transport.
  if (gen !== generation) return;
  transport?.stop();
  const mine = transportFactory({ credentials, iceServers: config.iceServers, log: note });
  transport = mine;
  // Events from a transport that has since been stopped or replaced are ignored, so a
  // late "registration failed" from a superseded credential cannot overwrite the live state.
  mine.on('linkState', (state, detail) => {
    if (transport !== mine) return;
    set({
      link: state,
      linkDetail: detail ?? null,
      ...(state === 'registered' ? { lastRegisteredAt: Date.now() } : {}),
    });
    note(`link ${state}${detail ? ` — ${detail}` : ''}`);
    reportLink(state, detail);
  });
  mine.on('error', (error) => {
    if (transport !== mine) return;
    note(`${error.code}: ${error.message}`);
    set({ linkDetail: error.message });
  });
  set({ credentialExpiresAt: credentials.expiresAt });
  mine.start();
  scheduleCredentialRefresh(credentials.expiresAt);
}

function scheduleCredentialRefresh(expiresAt: string): void {
  if (refreshTimer) clearTimeout(refreshTimer);
  const wait = new Date(expiresAt).getTime() - Date.now() - 10 * 60_000;
  refreshTimer = setTimeout(
    () => {
      if (activeCall) {
        // Never restart the SIP stack under a live call; do it when the call ends.
        pendingCredentialRefresh = true;
        return;
      }
      void startSip().catch((error) =>
        note(`credential refresh failed: ${signalwireErrorText(error)}`),
      );
    },
    Math.max(60_000, wait),
  );
}

/** Loads the portal state and, if the platform allows it, registers this browser. */
export function initSwPhone(): Promise<void> {
  if (starting) return starting;
  const gen = ++generation;
  starting = (async () => {
    set({ phase: 'loading', error: null });
    let bootstrap: SignalwireBootstrapDto;
    try {
      bootstrap = await swApi.bootstrap();
    } catch (error) {
      if (gen !== generation) return;
      set({ phase: 'unavailable', error: signalwireErrorText(error) });
      starting = null;
      return;
    }
    if (gen !== generation) return;
    set({ bootstrap });
    if (!bootstrap.readiness.canRegister) {
      set({ phase: 'blocked', error: null });
      starting = null;
      return;
    }
    try {
      set({ phase: 'starting' });
      const deviceId = await enroll();
      if (gen !== generation) return;
      set({ deviceId });
      await startSip(gen);
      if (gen !== generation) return;
      set({ phase: 'ready' });
    } catch (error) {
      if (gen !== generation) return;
      set({ phase: 'unavailable', error: signalwireErrorText(error) });
      starting = null;
    }
  })();
  return starting;
}

export async function refreshSwBootstrap(): Promise<void> {
  try {
    set({ bootstrap: await swApi.bootstrap() });
  } catch (error) {
    note(`bootstrap refresh failed: ${signalwireErrorText(error)}`);
  }
}

/** Leaves the portal: unregisters unless a call is still up. */
export function releaseSwPhone(): void {
  if (activeCall) return;
  generation += 1;
  if (refreshTimer) clearTimeout(refreshTimer);
  if (iceTimer) clearTimeout(iceTimer);
  transport?.stop();
  transport = null;
  starting = null;
  lastReportedLink = null;
  set({ phase: 'idle', link: 'idle', linkDetail: null });
}

function endCall(state: 'ended' | 'failed', notice: string | null): void {
  stopSignalwireRingback();
  const pc = activeCall?.peerConnection();
  activeCall = null;
  setCall({ state, notice, held: false, muted: false });
  const audio = remoteAudio;
  if (audio) audio.srcObject = null;
  stopMediaSampling();
  const sampled = lastMedia;
  lastMedia = null;
  // One last try in case the connection is still open; otherwise the last live sample.
  void summarizeSignalwireMedia(pc).then((final) => {
    const media = final && hasSignalwireRtp(final) ? final : sampled;
    return media ? report('media_stats', { media }) : undefined;
  });
  if (pendingCredentialRefresh) {
    pendingCredentialRefresh = false;
    void startSip().catch((error) =>
      note(`credential refresh failed: ${signalwireErrorText(error)}`),
    );
  }
  // Ask for the authoritative record; the CDR usually lands within seconds.
  const intentId = get().call.intentId;
  if (!intentId) return;
  const fetchRecord = async (attempt: number) => {
    try {
      const { call } = await swApi.callByIntent(intentId);
      if (get().call.intentId !== intentId) return;
      setCall({ record: call });
      if (call && call.reconciliationStatus === 'PENDING' && !call.outcome && attempt < 3) {
        setTimeout(() => void fetchRecord(attempt + 1), 4000);
      }
    } catch {
      // the Calls page will show it
    }
  };
  setTimeout(() => void fetchRecord(0), 2500);
}

function wire(call: SwCall): void {
  startMediaSampling(call);
  call.on((event) => {
    switch (event.type) {
      case 'remote-stream': {
        const audio = audioElement();
        if (audio) {
          audio.srcObject = event.stream;
          void audio
            .play()
            .catch(() => note('Remote audio needs a click to start (autoplay policy).'));
        }
        break;
      }
      case 'progress':
        if (event.earlyMedia) {
          // The carrier's own ringback or announcement is playing: never add ours.
          stopSignalwireRingback();
          setCall({ state: 'early_media' });
          void report('early_media', { sipCode: event.statusCode });
        } else if (get().call.state !== 'early_media') {
          startSignalwireRingback();
          setCall({ state: 'ringing' });
          void report('ringing', { sipCode: event.statusCode });
        }
        break;
      case 'accepted':
      case 'confirmed':
        if (get().call.state === 'active' || get().call.state === 'held') break;
        stopSignalwireRingback();
        setCall({ state: 'active', answeredAt: Date.now(), notice: null });
        void report('answered');
        break;
      case 'hold':
        setCall({ held: true, state: 'held' });
        void report('hold');
        break;
      case 'unhold':
        setCall({ held: false, state: 'active' });
        void report('unhold');
        break;
      case 'ended':
        void report('ended', { reason: event.cause });
        endCall('ended', null);
        break;
      case 'failed': {
        const outcome = describeSignalwireOutcome({
          sipCode: event.statusCode ?? null,
          reasonPhrase: event.reasonPhrase ?? null,
          hangupCause: null,
          answered: get().call.answeredAt != null,
        });
        void report('failed', {
          sipCode: event.statusCode,
          reason: event.reasonPhrase ?? event.cause,
        });
        endCall(
          'failed',
          event.cause === 'Canceled' ? 'Call canceled.' : `${outcome.title}. ${outcome.detail}`,
        );
        break;
      }
    }
  });
}

async function place(
  kind: 'pstn' | 'echo',
  destination: string | null,
  callerIdId?: string,
): Promise<void> {
  const { deviceId, link, call } = get();
  if (call.state !== 'none' && call.state !== 'ended' && call.state !== 'failed') return;
  if (!deviceId || !transport) {
    setCall({
      ...NO_CALL,
      state: 'failed',
      kind,
      notice: 'This browser is not connected to the SignalWire call server.',
    });
    return;
  }
  if (link !== 'registered') {
    setCall({
      ...NO_CALL,
      state: 'failed',
      kind,
      notice: 'Not registered with the SignalWire call server yet.',
    });
    return;
  }
  if (kind === 'pstn') {
    const check = checkSignalwireDestination(destination ?? '');
    if (!check.allowed) {
      setCall({ ...NO_CALL, state: 'failed', kind, destination, notice: check.message });
      return;
    }
  }
  reportSeq = 0;
  setCall({ ...NO_CALL, state: 'preparing', kind, destination });
  let intent;
  try {
    intent = await swApi.prepare({
      deviceId,
      kind,
      destination: destination ?? undefined,
      callerIdId,
    });
  } catch (error) {
    setCall({ state: 'failed', notice: signalwireErrorText(error) });
    return;
  }
  setCall({
    intentId: intent.intentId,
    state: 'calling',
    destination: intent.destinationE164 ?? destination,
  });
  try {
    activeCall = await transport.call(intent.sipTarget, {
      intentId: intent.intentId,
      microphoneId: swMicrophoneForCall(),
    });
  } catch (error) {
    void report('failed', {
      reason: error instanceof Error ? error.message.slice(0, 100) : 'invite_failed',
    });
    endCall('failed', error instanceof Error ? error.message : 'The call could not be placed.');
    return;
  }
  wire(activeCall);
  void report('invite_sent');
}

export const swPhone = {
  callNumber: (destination: string, callerIdId?: string) => place('pstn', destination, callerIdId),
  echoTest: () => place('echo', null),
  hangup(): void {
    if (activeCall) {
      activeCall.terminate();
      return;
    }
    const record = get().call.record;
    if (record) void swApi.hangup(record.id).catch(() => undefined);
    stopSignalwireRingback();
    setCall({ state: 'ended' });
  },
  toggleMute(): void {
    if (!activeCall) return;
    const muted = !get().call.muted;
    activeCall.mute(muted);
    setCall({ muted });
  },
  toggleHold(): void {
    if (!activeCall) return;
    if (get().call.held) activeCall.unhold();
    else activeCall.hold();
  },
  sendDtmf(digits: string): void {
    if (!activeCall || !/^[0-9*#A-D]+$/i.test(digits)) return;
    activeCall.sendDtmf(digits);
    void report('dtmf');
  },
  dismiss(): void {
    if (activeCall) return;
    setCall(NO_CALL);
  },
  async reconnect(): Promise<void> {
    if (activeCall) return;
    try {
      await startSip();
    } catch (error) {
      set({ linkDetail: signalwireErrorText(error) });
    }
  },
};

export function isSwCallLive(state: SwCallState): boolean {
  return (
    state === 'preparing' ||
    state === 'calling' ||
    state === 'ringing' ||
    state === 'early_media' ||
    state === 'active' ||
    state === 'held'
  );
}

/** Test helper: back to a clean slate. */
export function resetSwPhoneForTests(): void {
  stopMediaSampling();
  lastMedia = null;
  generation += 1;
  transport?.stop();
  transport = null;
  activeCall = null;
  starting = null;
  lastReportedLink = null;
  if (refreshTimer) clearTimeout(refreshTimer);
  if (iceTimer) clearTimeout(iceTimer);
  stopSignalwireRingback();
  set({
    phase: 'idle',
    error: null,
    bootstrap: null,
    deviceId: null,
    link: 'idle',
    linkDetail: null,
    lastRegisteredAt: null,
    credentialExpiresAt: null,
    call: NO_CALL,
    log: [],
  });
}
