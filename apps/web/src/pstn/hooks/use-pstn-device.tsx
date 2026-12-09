import type {
  PstnHealthDto,
  PstnNumberDto,
  PstnProvider,
  WsPstnInboundCallEvent,
} from '@pstn-twilio/shared';
import { useCallback, useEffect, useSyncExternalStore } from 'react';

import { ApiError } from '../../lib/api-client';
import { getSocket } from '../../lib/realtime';
import { startRingback, stopRingback } from '../../softphone/lib/ringback';
import {
  createJssipTransport,
  type RemoteCall,
  type SoftphoneTransport,
  type TransportLinkState,
} from '../../softphone/lib/sip-transport';
import { pstnApi, type PstnApi } from '../lib/pstn-api';
import { pstnDeviceId } from '../lib/pstn-device';

/**
 * The SIP runtime for one carrier portal.
 *
 * One store per provider, created on first use and shared by every component that
 * subscribes. The shape mirrors `softphone/hooks/use-softphone-device` because that
 * design survived a real deployment, but nothing here is shared with it: a VoIP.ms
 * page must not be able to move BulkVS's call state, and two module-level singletons
 * are the simplest way to guarantee that.
 *
 * Invariants, each of which the code below enforces:
 *
 *  - **Registration state is reported, never inferred.** `linkState` is whatever the
 *    SIP transport last said. A timeout does not become "registered" and an HTTP
 *    success does not become "registered".
 *  - **No automatic dialling.** `transport.call()` is reachable only from `dial()`,
 *    which is reachable only from a click. A reconnect never re-dials.
 *  - **The timer starts on the 200 OK.** `answeredAt` is set from the answered event,
 *    and the call timer reads it; `calling` never counts.
 *  - **The caller ID is not chosen here.** `prepareCall` returns the number the server
 *    picked, and the SIP INVITE carries only the intent id.
 *  - **One ringback source.** Started when an outbound call starts, stopped on every
 *    terminal transition and on unmount.
 */

export type PstnLinkState =
  | 'idle'
  | 'connecting'
  | 'registering'
  | 'registered'
  | 'reconnecting'
  | 'auth-failed'
  | 'network-unavailable'
  | 'media-unavailable'
  | 'failed';

export type PstnCallState =
  | 'none'
  | 'preparing'
  | 'calling'
  | 'ringing'
  | 'answered'
  | 'held'
  | 'ending'
  | 'ended'
  | 'failed';

export interface PstnCallSnapshot {
  state: PstnCallState;
  direction: 'INBOUND' | 'OUTBOUND' | null;
  /** The far end, for display. */
  remoteNumber: string | null;
  /** Our database id for this call, when the API told us. */
  callId: string | null;
  isMuted: boolean;
  isHeld: boolean;
  answeredAt: number | null;
  endedAt: number | null;
  notice: string | null;
  microphoneId: string | null;
}

export interface PstnDeviceSnapshot {
  provider: PstnProvider;
  deviceId: string | null;
  linkState: PstnLinkState;
  linkDetail: string | null;
  registrationExpiresAt: string | null;
  call: PstnCallSnapshot;
  numbers: PstnNumberDto[];
  health: PstnHealthDto | null;
  error: string | null;
  starting: boolean;
}

const EMPTY_CALL: PstnCallSnapshot = {
  state: 'none',
  direction: null,
  remoteNumber: null,
  callId: null,
  isMuted: false,
  isHeld: false,
  answeredAt: null,
  endedAt: null,
  notice: null,
  microphoneId: null,
};

interface Store {
  snapshot: PstnDeviceSnapshot;
  listeners: Set<() => void>;
  api: PstnApi;
  transport: SoftphoneTransport | null;
  remote: RemoteCall | null;
  audio: HTMLAudioElement | null;
  startedAt: number | null;
  inboundCallIds: Map<string, string>;
  socketBound: boolean;
  initPromise: Promise<void> | null;
}

const stores = new Map<PstnProvider, Store>();

function emptySnapshot(provider: PstnProvider): PstnDeviceSnapshot {
  return {
    provider,
    deviceId: null,
    linkState: 'idle',
    linkDetail: null,
    registrationExpiresAt: null,
    call: { ...EMPTY_CALL },
    numbers: [],
    health: null,
    error: null,
    starting: false,
  };
}

function storeFor(provider: PstnProvider): Store {
  const existing = stores.get(provider);
  if (existing) return existing;
  const store: Store = {
    snapshot: emptySnapshot(provider),
    listeners: new Set(),
    api: pstnApi(provider),
    transport: null,
    remote: null,
    audio: null,
    startedAt: null,
    inboundCallIds: new Map(),
    socketBound: false,
    initPromise: null,
  };
  stores.set(provider, store);
  return store;
}

function set(store: Store, patch: Partial<PstnDeviceSnapshot>): void {
  store.snapshot = { ...store.snapshot, ...patch };
  for (const listener of store.listeners) listener();
}

function setCall(store: Store, patch: Partial<PstnCallSnapshot>): void {
  set(store, { call: { ...store.snapshot.call, ...patch } });
}

/**
 * Maps the transport's own vocabulary onto the portal's.
 *
 * The transport reports what JsSIP actually said; this function only renames, it never
 * infers. In particular `registration-failed` does not become `registered` after a
 * timeout, and `disconnected` does not become `registering` while a retry is pending —
 * the distinction the user needs is "the credential was refused" versus "the network
 * is gone".
 */
function linkStateFrom(state: TransportLinkState): PstnLinkState {
  switch (state) {
    case 'idle':
      return 'idle';
    case 'connecting':
      return 'connecting';
    case 'connected':
      return 'registering';
    case 'registered':
      return 'registered';
    case 'registration-failed':
      return 'auth-failed';
    case 'disconnected':
      return 'reconnecting';
    case 'unregistered':
      return 'reconnecting';
    default:
      return 'failed';
  }
}

/** The operator-facing sentence for a failure, with no credential in it. */
export function pstnErrorText(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 0) {
      return 'The API did not answer. It may still be waking up; try again in a moment.';
    }
    const payload = error.payload as { reason?: string; message?: string } | undefined;
    if (payload?.message) return payload.message;
    return error.message;
  }
  return error instanceof Error ? error.message : 'Something went wrong.';
}

function ensureAudio(store: Store): HTMLAudioElement | null {
  if (typeof Audio === 'undefined') return null;
  if (!store.audio) {
    const element = new Audio();
    element.autoplay = true;
    store.audio = element;
  }
  return store.audio;
}

/** Binds the inbound-call realtime event so a decline can name the right call. */
function bindInboundEvents(store: Store): void {
  if (store.socketBound || typeof window === 'undefined') return;
  store.socketBound = true;
  const event =
    store.snapshot.provider === 'VOIPMS' ? 'voipms.call.inbound' : 'telnyx.call.inbound';
  try {
    const socket = getSocket();
    socket.on(event, (payload: WsPstnInboundCallEvent) => {
      if (!payload?.fromE164) return;
      store.inboundCallIds.set(normalizeForMatch(payload.fromE164), payload.callId);
    });
  } catch {
    // Realtime is an accelerator here: without it an inbound call still rings and can
    // be answered; only the "which row is this" hint is missing.
  }
}

function normalizeForMatch(value: string): string {
  return value.replace(/[^\d]/g, '').slice(-10);
}

/**
 * Starts the device. Idempotent: `init()` twice does one mint, not two, because a
 * second mint would rotate the credential the first registration is using.
 */
async function init(provider: PstnProvider): Promise<void> {
  const store = storeFor(provider);
  if (store.initPromise) return store.initPromise;
  store.initPromise = (async () => {
    set(store, { starting: true, error: null, linkState: 'connecting' });
    bindInboundEvents(store);
    try {
      const deviceId = pstnDeviceId(provider);
      set(store, { deviceId });

      const [registration, card] = await Promise.all([
        store.api.mintCredential({
          deviceId,
          name: `${provider === 'VOIPMS' ? 'VoIP.ms' : 'Telnyx'} softphone`,
          platform: typeof navigator === 'undefined' ? undefined : navigator.platform,
        }),
        store.api.bootstrap().catch(() => null),
      ]);

      if (card) {
        set(store, { numbers: card.numbers, health: card.health });
      }

      const transport = createJssipTransport({
        credentials: {
          username: registration.username,
          password: registration.password,
          realm: registration.realm,
          wssUrl: registration.sipUri,
          expiresAt: registration.expiresAt,
          registrationExpirySeconds: 300,
        },
        iceServers: registration.iceServers,
        attachAudio: (stream) => {
          const element = ensureAudio(store);
          if (!element) return;
          element.srcObject = stream;
          void element.play().catch(() => undefined);
        },
      });

      transport.on('linkState', (state) => {
        set(store, { linkState: linkStateFrom(state), linkDetail: state });
      });
      transport.on('incoming', (call) => {
        store.remote = call;
        const remote = call.remoteIdentity ?? null;
        const callId = remote
          ? (store.inboundCallIds.get(normalizeForMatch(remote)) ?? null)
          : null;
        store.startedAt = Date.now();
        setCall(store, {
          state: 'ringing',
          direction: 'INBOUND',
          remoteNumber: remote,
          callId,
          answeredAt: null,
          endedAt: null,
          isMuted: false,
          isHeld: false,
          notice: 'Incoming call',
        });
        startRingback();
      });
      transport.on('error', (problem) => {
        set(store, { error: problem.message });
      });

      store.transport = transport;
      transport.start();
      transport.register();

      set(store, {
        starting: false,
        registrationExpiresAt: registration.expiresAt,
        linkState: 'registering',
      });
    } catch (error) {
      set(store, { starting: false, error: pstnErrorText(error), linkState: 'failed' });
    }
  })();
  return store.initPromise;
}

function endCall(store: Store, notice: string, state: PstnCallState = 'ended'): void {
  stopRingback();
  store.remote = null;
  setCall(store, {
    state,
    endedAt: Date.now(),
    isHeld: false,
    isMuted: false,
    notice,
  });
}

async function dial(
  provider: PstnProvider,
  input: { numberId: string; destination: string; recordCall?: boolean },
): Promise<void> {
  const store = storeFor(provider);
  const deviceId = store.snapshot.deviceId;
  if (!deviceId || !store.transport) {
    set(store, { error: 'The softphone is not ready yet. Wait for it to register.' });
    return;
  }
  if (
    store.snapshot.call.state !== 'none' &&
    store.snapshot.call.state !== 'ended' &&
    store.snapshot.call.state !== 'failed'
  ) {
    set(store, { error: 'There is already a call in progress.' });
    return;
  }

  set(store, { error: null });
  setCall(store, {
    state: 'preparing',
    direction: 'OUTBOUND',
    remoteNumber: input.destination,
    callId: null,
    answeredAt: null,
    endedAt: null,
    notice: null,
  });

  try {
    const prepared = await store.api.prepareCall({
      phoneNumberId: input.numberId,
      destinationNumber: input.destination,
      deviceId,
      recordCall: input.recordCall,
    });

    store.startedAt = Date.now();
    setCall(store, { state: 'calling', notice: null });

    const remote = await store.transport.call(prepared.requestUri, {
      intentId: prepared.intentId,
      intentHeader: prepared.intentHeader,
    });
    store.remote = remote;
    startRingback();

    remote.on((event) => {
      switch (event.type) {
        case 'progress':
          setCall(store, { state: 'ringing' });
          break;
        case 'accepted':
        case 'confirmed':
          stopRingback();
          setCall(store, { state: 'answered', answeredAt: Date.now(), notice: null });
          // Tell the API which device answered so the other ringing devices stop.
          // Best-effort: the call itself is already up.
          if (store.snapshot.call.callId && deviceId) {
            void store.api.claim(store.snapshot.call.callId, deviceId).catch(() => undefined);
          }
          break;
        case 'hold':
          setCall(store, { isHeld: true, state: 'held' });
          break;
        case 'unhold':
          setCall(store, { isHeld: false, state: 'answered' });
          break;
        case 'ended':
          endCall(store, event.cause ? `Call ended: ${event.cause}` : 'Call ended.');
          break;
        case 'failed':
          endCall(
            store,
            event.cause ? `Call failed: ${event.cause}` : 'The call could not be placed.',
            'failed',
          );
          break;
        default:
          break;
      }
    });
  } catch (error) {
    stopRingback();
    setCall(store, {
      state: 'failed',
      endedAt: Date.now(),
      notice: pstnErrorText(error),
    });
    set(store, { error: pstnErrorText(error) });
  }
}

async function answer(provider: PstnProvider): Promise<void> {
  const store = storeFor(provider);
  if (!store.remote) {
    set(store, { error: 'There is no ringing call to answer.' });
    return;
  }
  stopRingback();
  try {
    store.remote.accept();
    setCall(store, { state: 'answered', answeredAt: Date.now(), notice: null });
    const deviceId = store.snapshot.deviceId;
    const callId = store.snapshot.call.callId;
    if (deviceId && callId) {
      await store.api.claim(callId, deviceId).catch(() => undefined);
    }
  } catch (error) {
    endCall(store, pstnErrorText(error), 'failed');
  }
}

async function decline(provider: PstnProvider): Promise<void> {
  const store = storeFor(provider);
  const deviceId = store.snapshot.deviceId;
  const callId = store.snapshot.call.callId;
  stopRingback();
  try {
    if (deviceId && callId) {
      await store.api.decline(callId, deviceId).catch(() => undefined);
    }
    store.remote?.reject(486);
  } finally {
    endCall(store, 'Call declined.');
  }
}

async function hangup(provider: PstnProvider): Promise<void> {
  const store = storeFor(provider);
  const callId = store.snapshot.call.callId;
  const deviceId = store.snapshot.deviceId;
  setCall(store, { state: 'ending' });
  stopRingback();
  try {
    // Ask the switch first: it owns the media path, and its command queue survives an
    // API restart. The SIP BYE follows so the browser releases the microphone even if
    // the queue is delayed.
    if (callId) await store.api.hangup(callId).catch(() => undefined);
  } finally {
    store.remote?.terminate();
    void deviceId;
    endCall(store, 'Call ended.');
  }
}

function toggleMute(provider: PstnProvider): void {
  const store = storeFor(provider);
  const next = !store.snapshot.call.isMuted;
  store.remote?.mute(next);
  setCall(store, { isMuted: next });
}

async function toggleHold(provider: PstnProvider): Promise<void> {
  const store = storeFor(provider);
  const callId = store.snapshot.call.callId;
  const next = !store.snapshot.call.isHeld;
  if (!callId) {
    set(store, { error: 'Hold needs a call the server knows about.' });
    return;
  }
  try {
    if (next) await store.api.hold(callId);
    else await store.api.resume(callId);
    setCall(store, { isHeld: next, state: next ? 'held' : 'answered' });
  } catch (error) {
    set(store, { error: pstnErrorText(error) });
  }
}

async function sendDtmf(provider: PstnProvider, digits: string): Promise<void> {
  const store = storeFor(provider);
  const callId = store.snapshot.call.callId;
  if (!callId) {
    set(store, { error: 'Keypad tones need a connected call.' });
    return;
  }
  try {
    await store.api.dtmf(callId, digits);
  } catch (error) {
    set(store, { error: pstnErrorText(error) });
  }
}

async function refresh(provider: PstnProvider): Promise<void> {
  const store = storeFor(provider);
  try {
    const card = await store.api.bootstrap();
    set(store, { numbers: card.numbers, health: card.health, error: null });
  } catch (error) {
    set(store, { error: pstnErrorText(error) });
  }
}

function reset(provider: PstnProvider): void {
  const store = storeFor(provider);
  stopRingback();
  store.transport?.stop();
  store.transport = null;
  store.remote = null;
  store.startedAt = null;
  store.initPromise = null;
  store.socketBound = false;
  store.snapshot = emptySnapshot(provider);
}

// ---------------------------------------------------------------------------
// React binding
// ---------------------------------------------------------------------------

export function usePstnDevice(provider: PstnProvider) {
  const store = storeFor(provider);
  const snapshot = useSyncExternalStore(
    (listener) => {
      store.listeners.add(listener);
      return () => store.listeners.delete(listener);
    },
    () => store.snapshot,
    () => store.snapshot,
  );

  const initOnce = useCallback(() => void init(provider), [provider]);

  useEffect(() => {
    return () => {
      // Leaving the portal releases the SIP stack, but only once the call is over:
      // unmounting mid-call must not hang up on the user without a hangup.
      const state = store.snapshot.call.state;
      if (state === 'none' || state === 'ended' || state === 'failed') {
        reset(provider);
      }
    };
  }, [provider, store]);

  return {
    ...snapshot,
    init: initOnce,
    dial: (input: { numberId: string; destination: string; recordCall?: boolean }) =>
      dial(provider, input),
    answer: () => answer(provider),
    decline: () => decline(provider),
    hangup: () => hangup(provider),
    toggleMute: () => toggleMute(provider),
    toggleHold: () => toggleHold(provider),
    sendDtmf: (digits: string) => sendDtmf(provider, digits),
    refresh: () => refresh(provider),
  };
}

/** The provider's call as it is right now, without waiting for a re-render. */
export function getPstnCall(provider: PstnProvider): PstnCallSnapshot {
  return storeFor(provider).snapshot.call;
}

/** Test seam: drops every store. Not used by the application. */
export function resetPstnStoresForTests(): void {
  for (const [provider] of stores) reset(provider);
  stores.clear();
}
