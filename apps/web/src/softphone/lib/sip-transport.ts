/**
 * The SIP transport boundary.
 *
 * JsSIP is behind this interface so that all the reliability logic — registration
 * recovery, call state, media handling — lives in `use-softphone-device.tsx`, where it
 * is plain TypeScript and can be tested with a fake transport. That split is
 * deliberate: a runtime whose correctness depends on a browser library's internal
 * behaviour cannot be unit-tested, and this runtime's job is to not drop calls.
 *
 * Library choice (recorded because it is a decision, not an accident):
 *   JsSIP 3.14.0 over SIP.js 0.21.2. JsSIP's most recent publish is four years newer;
 *   a browser telephony runtime is exposed to browser behaviour changes, so a stale
 *   dependency is a bigger risk than JsSIP's CommonJS packaging, which Vite prebundles.
 */

export type TransportLinkState =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'disconnected'
  | 'registered'
  | 'unregistered'
  | 'registration-failed';

export interface SipCredentials {
  username: string;
  password: string;
  realm: string;
  wssUrl: string;
  /** Expiry of the credential itself, so the transport can warn before it lapses. */
  expiresAt: string;
  registrationExpirySeconds: number;
}

export interface IceServerConfig {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export type RemoteCallEvent =
  | { type: 'progress' }
  | { type: 'accepted' }
  | { type: 'confirmed' }
  | { type: 'hold' }
  | { type: 'unhold' }
  | { type: 'ended'; cause: string }
  | { type: 'failed'; cause: string; statusCode?: number }
  /** The far end's audio arrived. The runtime plays it; JsSIP does not. */
  | { type: 'remote-stream'; stream: MediaStream };

/** Which microphone a call should capture. `null` lets the browser choose. */
export interface CallMediaOptions {
  microphoneId?: string | null;
}

/** Options for placing an outbound call. */
export interface PlaceCallOptions extends CallMediaOptions {
  /**
   * The single-use call intent the API minted for this call. It travels as
   * `X-Softphone-Intent`; FreeSWITCH asks the API to check and consume it before it
   * routes the call, so a call without a valid one is refused.
   */
  intentId?: string;
  /**
   * Which header carries the intent. Defaults to the BulkVS `X-Softphone-Intent`, so
   * nothing on the existing path changes. The VoIP.ms and Telnyx portals pass
   * `X-Pstn-Intent`, which is the header their dialplan binding reads — one
   * transport, two carriers, no shared magic string.
   */
  intentHeader?: IntentHeaderName;
}

/** The only header names this transport will set. Anything else is not sent. */
export type IntentHeaderName = 'X-Softphone-Intent' | 'X-Pstn-Intent';
const INTENT_HEADERS: readonly IntentHeaderName[] = ['X-Softphone-Intent', 'X-Pstn-Intent'];

/** Intent ids are UUIDs. Anything else is not sent, so it cannot inject a header. */
const INTENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The session timer an outgoing call offers (`Session-Expires`), in seconds.
 *
 * JsSIP's default is 90, the RFC 4028 floor, but FreeSWITCH answers anything under 120
 * with "422 Session Interval Too Small" (`Min-SE: 120`), and JsSIP 3.x does not retry
 * after a 422. Every browser call then fails before authentication. Measured against
 * the production switch on 2026-12-07: 90 → 422, 120 → accepted. The profile's
 * `minimum-session-expires` parameter does not change that answer.
 */
export const SESSION_TIMER_SECONDS = 120;

export function intentHeaders(
  intentId: string | undefined,
  header: IntentHeaderName = 'X-Softphone-Intent',
): string[] {
  if (!intentId || !INTENT_ID.test(intentId)) return [];
  const name = INTENT_HEADERS.includes(header) ? header : 'X-Softphone-Intent';
  return [`${name}: ${intentId}`];
}

export function audioConstraints(options?: CallMediaOptions): MediaStreamConstraints {
  const id = options?.microphoneId;
  return { audio: id ? { deviceId: { exact: id } } : true, video: false };
}

export interface RemoteCall {
  id: string;
  direction: 'incoming' | 'outgoing';
  remoteIdentity: string;
  /** Answer an incoming call. No-op for an outgoing call. */
  accept(options?: CallMediaOptions): void;
  /** Reject an incoming call with a SIP status code. */
  reject(statusCode?: number): void;
  /** Hang up, whichever direction and whichever state. */
  terminate(): void;
  hold(): void;
  unhold(): void;
  mute(muted: boolean): void;
  sendDtmf(digits: string): void;
  /**
   * Swaps the microphone on a live call without renegotiating. The new track
   * inherits the old one's enabled flag, so a muted call stays muted.
   */
  replaceMicrophone(track: MediaStreamTrack): Promise<void>;
  on(listener: (event: RemoteCallEvent) => void): void;
  /** Local and remote streams, when the browser has them. */
  streams(): { local: MediaStream | null; remote: MediaStream | null };
}

export interface TransportEvents {
  linkState: (state: TransportLinkState, detail?: string) => void;
  incoming: (call: RemoteCall) => void;
  /** A SIP failure the user must be told about, already de-jargoned. */
  error: (error: { code: string; message: string }) => void;
}

export interface SoftphoneTransport {
  start(): void;
  stop(): void;
  register(): void;
  unregister(): void;
  isRegistered(): boolean;
  call(uri: string, options?: PlaceCallOptions): Promise<RemoteCall>;
  on<K extends keyof TransportEvents>(event: K, listener: TransportEvents[K]): void;
  off<K extends keyof TransportEvents>(event: K, listener: TransportEvents[K]): void;
  /** Replaces the ICE server list, e.g. after a fresh TURN credential is issued. */
  setIceServers(servers: IceServerConfig[]): void;
}

// ---------------------------------------------------------------------------
// JsSIP-backed implementation
// ---------------------------------------------------------------------------

/** A hand-written view of the parts of JsSIP we use, so `noImplicitAny` stays on
 *  while the library's own (very loose) types stay outside our control. */
interface JssipUa {
  start(): void;
  stop(): void;
  register(): void;
  unregister(options?: unknown): void;
  call(target: string, options?: unknown): unknown;
  on(event: string, listener: (...args: never[]) => void): void;
  removeAllListeners?(): void;
}
interface JssipUaConstructor {
  new (config: Record<string, unknown>): JssipUa;
}
interface JssipSocketConstructor {
  new (url: string): unknown;
}
interface JssipModule {
  UA: JssipUaConstructor;
  WebSocketInterface: JssipSocketConstructor;
}

export interface JssipTransportOptions {
  credentials: SipCredentials;
  iceServers?: IceServerConfig[];
  /** Session timers keep a NAT pinhole alive and detect a dead peer. */
  sessionTimers?: boolean;
  /** Registry of audio elements by remote stream key; owned by the caller. */
  attachAudio?: (stream: MediaStream | null) => void;
  logger?: (message: string) => void;
}

export function createJssipTransport(options: JssipTransportOptions): SoftphoneTransport {
  const listeners: { [K in keyof TransportEvents]: Set<TransportEvents[K]> } = {
    linkState: new Set(),
    incoming: new Set(),
    error: new Set(),
  };
  const log = options.logger ?? (() => undefined);

  let ua: JssipUa | null = null;
  let registered = false;
  /**
   * True only while `ua.call()` runs. JsSIP announces every session it creates,
   * our own outgoing calls included, through a synchronous `newRTCSession` event
   * from inside `ua.call()`; this is how that handler tells ours apart.
   */
  let creatingCall = false;
  let iceServers = options.iceServers ?? [];

  function emit<K extends keyof TransportEvents>(
    event: K,
    ...args: Parameters<TransportEvents[K]>
  ): void {
    for (const listener of listeners[event]) {
      try {
        (listener as (...a: unknown[]) => void)(...args);
      } catch (error) {
        log(`SIP listener threw: ${error instanceof Error ? error.message : 'unknown'}`);
      }
    }
  }

  function buildUa(module: JssipModule): JssipUa {
    const socket = new module.WebSocketInterface(options.credentials.wssUrl);
    const config: Record<string, unknown> = {
      sockets: [socket],
      uri: `sip:${options.credentials.username}@${options.credentials.realm}`,
      password: options.credentials.password,
      display_name: 'Softphone',
      register: true,
      // Session timers let the media server notice a browser that vanished rather
      // than leaving the PSTN leg running until the carrier's ceiling.
      session_timers: options.sessionTimers ?? true,
      register_expires: options.credentials.registrationExpirySeconds,
      // Expires in the REGISTER are relative to now, and are refreshed by the stack.
      user_agent: 'pstn-twilio-softphone',
      trace_sip: false,
      pcConfig: { iceServers: iceServers as RTCIceServer[] },
      // JsSIP calls this when a candidate needs a relay; the browser side owns TURN.
      hackWssInTransport: false,
      // Browsers behind restrictive firewalls can need a longer gather window;
      // the default is left alone so a slow gather cannot delay every call.
      connection_recovery_min_interval: 2,
      connection_recovery_max_interval: 30,
    };

    const created = new module.UA(config);

    created.on('connecting', () => emit('linkState', 'connecting'));
    created.on('connected', () => emit('linkState', 'connected'));
    created.on('disconnected', (data: unknown) => {
      registered = false;
      // JsSIP passes the WebSocket close code. 1006 with no reason is what a
      // refused TLS certificate or an unreachable port looks like from a browser.
      const code = Number((data as { code?: number })?.code ?? 0);
      emit('linkState', 'disconnected', code ? `WebSocket closed (${code})` : undefined);
    });
    created.on('registered', () => {
      registered = true;
      emit('linkState', 'registered');
    });
    created.on('unregistered', () => {
      registered = false;
      emit('linkState', 'unregistered');
    });
    created.on('registrationFailed', (cause: unknown) => {
      registered = false;
      // The cause is a JsSIP object with `cause` and `status_code`. Both matter:
      // a 401/407 needs a fresh credential, a 5xx is transient.
      const reason = String((cause as { cause?: string })?.cause ?? 'unknown');
      const status = Number((cause as { status_code?: number })?.status_code ?? 0);
      emit('linkState', 'registration-failed', `${reason}${status ? ` (${status})` : ''}`);
      emit('error', {
        code: status === 401 || status === 407 ? 'sip_auth_failed' : 'sip_registration_failed',
        message:
          status === 401 || status === 407
            ? 'The call server rejected this device’s credential. Reconnect to refresh it.'
            : 'Could not register with the call server. It may be temporarily unavailable.',
      });
    });

    created.on('newRTCSession', (data: unknown) => {
      const payload = data as { session?: unknown; originator?: string };
      const session = payload.session;
      if (!session) return;
      const remote = wrapSession(
        session,
        payload.originator === 'remote' ? 'incoming' : 'outgoing',
        log,
        () => iceServers,
      );
      if (payload.originator === 'remote') {
        emit('incoming', remote);
      } else if (!creatingCall) {
        // An outgoing call created by the stack outside our own `call()` is not
        // something this app does; it is dropped rather than silently surfaced.
        // (Terminating every local session here would cancel each call the user
        // places before its INVITE is sent.)
        log('Ignoring an outgoing session the app did not create.');
        remote.terminate();
      }
    });

    return created;
  }

  return {
    start() {
      if (ua) return;
      emit('linkState', 'connecting');
      void import('jssip')
        .then((module) => {
          ua = buildUa(module as unknown as JssipModule);
          ua.start();
        })
        .catch((error: unknown) => {
          emit('linkState', 'disconnected');
          emit('error', {
            code: 'sip_library_unavailable',
            message:
              error instanceof Error
                ? `The SIP library could not be loaded: ${error.message}`
                : 'The SIP library could not be loaded.',
          });
        });
    },
    stop() {
      registered = false;
      if (!ua) return;
      try {
        ua.removeAllListeners?.();
        ua.stop();
      } catch {
        // A stack that is already gone has nothing to stop.
      }
      ua = null;
      emit('linkState', 'idle');
    },
    register() {
      if (!ua) {
        this.start();
        return;
      }
      try {
        ua.register();
      } catch (error) {
        emit('error', {
          code: 'sip_register_failed',
          message: error instanceof Error ? error.message : 'Could not re-register.',
        });
      }
    },
    unregister() {
      registered = false;
      try {
        ua?.unregister({ all: false });
      } catch {
        // ignore
      }
    },
    isRegistered() {
      return registered;
    },
    async call(uri, callOptions) {
      if (!ua) throw new Error('The SIP stack is not started.');
      let session: unknown;
      creatingCall = true;
      try {
        session = ua.call(uri, {
          extraHeaders: intentHeaders(callOptions?.intentId, callOptions?.intentHeader),
          sessionTimersExpires: SESSION_TIMER_SECONDS,
          mediaConstraints: audioConstraints(callOptions),
          pcConfig: { iceServers: iceServers as RTCIceServer[] },
          rtcOfferConstraints: { offerToReceiveAudio: true, offerToReceiveVideo: false },
        });
      } finally {
        creatingCall = false;
      }
      // A session JsSIP already ended inside `ua.call()` has fired its `failed`
      // event before anyone could listen; report it instead of handing back a
      // call that would sit in "Calling" forever.
      if ((session as { isEnded?: () => boolean }).isEnded?.()) {
        throw new Error('The call ended before it could be placed.');
      }
      return wrapSession(session, 'outgoing', log, () => iceServers);
    },
    on(event, listener) {
      listeners[event].add(listener);
    },
    off(event, listener) {
      listeners[event].delete(listener);
    },
    setIceServers(servers) {
      iceServers = servers;
    },
  };
}

/** Adapts a JsSIP `RTCSession` to the narrow `RemoteCall` the runtime uses. */
/** After a server-reflexive candidate, how long to wait for a relay candidate. */
export const ICE_RELAY_GRACE_MS = 1500;
/** The longest a call waits for candidates before its SDP is sent anyway. */
export const ICE_MAX_WAIT_MS = 4000;

type IceCandidateEvent = {
  candidate?: { type?: string | null; candidate?: string } | null;
  ready: () => void;
};

/**
 * FreeSWITCH does not take trickle ICE, so JsSIP sends an offer (or the answer of an
 * incoming call) only when candidate gathering has finished. A browser with an
 * interface that cannot reach the STUN/TURN server (a VPN, Hyper-V or WSL adapter)
 * keeps gathering until Chrome's STUN timeouts expire, about 40 s, and the INVITE or
 * 200 OK waits that long; an incoming call is lost meanwhile.
 *
 * Send as soon as a relay candidate exists, since a relay always gives a path; after a
 * server-reflexive one, allow ICE_RELAY_GRACE_MS for a relay to follow; and never wait
 * longer than ICE_MAX_WAIT_MS. JsSIP still sends at once when gathering completes
 * sooner.
 *
 * Installed once per session: an outgoing session is wrapped twice (by the
 * `newRTCSession` handler and by `call()`).
 */
const sessionsWithIcePolicy = new WeakSet<object>();

export function installIceReadyPolicy(session: {
  on(event: string, listener: (...args: never[]) => void): void;
}): void {
  if (sessionsWithIcePolicy.has(session)) return;
  sessionsWithIcePolicy.add(session);
  let round: (() => void) | null = null;
  let done = false;
  let graceTimer: ReturnType<typeof setTimeout> | null = null;
  let capTimer: ReturnType<typeof setTimeout> | null = null;

  const clearTimers = () => {
    if (graceTimer) clearTimeout(graceTimer);
    if (capTimer) clearTimeout(capTimer);
    graceTimer = null;
    capTimer = null;
  };

  session.on('icecandidate', (event: IceCandidateEvent) => {
    // Each gathering round (the first offer or answer, a re-INVITE) has its own ready().
    if (event.ready !== round) {
      clearTimers();
      round = event.ready;
      done = false;
    }
    if (done) return;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimers();
      event.ready();
    };
    const type =
      event.candidate?.type ?? / typ (\w+)/.exec(event.candidate?.candidate ?? '')?.[1] ?? null;
    if (!capTimer) capTimer = setTimeout(finish, ICE_MAX_WAIT_MS);
    if (type === 'relay') finish();
    else if (type === 'srflx' && !graceTimer) graceTimer = setTimeout(finish, ICE_RELAY_GRACE_MS);
  });
  session.on('ended', () => clearTimers());
  session.on('failed', () => clearTimers());
}

function wrapSession(
  session: unknown,
  direction: 'incoming' | 'outgoing',
  log: (m: string) => void,
  currentIceServers: () => IceServerConfig[],
): RemoteCall {
  const s = session as {
    id?: string;
    on(event: string, listener: (...args: never[]) => void): void;
    answer?(options?: unknown): void;
    terminate?(options?: unknown): void;
    hold?(options?: unknown): void;
    unhold?(options?: unknown): void;
    mute?(options?: unknown): void;
    unmute?(): void;
    sendDTMF?(digits: string, options?: unknown): void;
    connection?: RTCPeerConnection | null;
    isEstablished?(): boolean;
    remote_identity?: { uri?: { user?: string; host?: string } };
  };

  installIceReadyPolicy(s);

  const listeners = new Set<(event: RemoteCallEvent) => void>();
  const notify = (event: RemoteCallEvent) => {
    for (const listener of listeners) {
      try {
        listener(event);
      } catch (error) {
        log(`Call listener threw: ${error instanceof Error ? error.message : 'unknown'}`);
      }
    }
  };

  // JsSIP never plays the far end's audio; the app has to. The peer connection
  // exists from the INVITE for an outgoing call and from the answer for an
  // incoming one, and JsSIP announces it with `peerconnection` either way.
  let remoteStream: MediaStream | null = null;
  const watchPeer = (pc: RTCPeerConnection | null | undefined) => {
    if (!pc) return;
    pc.addEventListener('track', (event: RTCTrackEvent) => {
      if (event.track.kind !== 'audio') return;
      remoteStream = event.streams[0] ?? new MediaStream([event.track]);
      notify({ type: 'remote-stream', stream: remoteStream });
    });
  };
  if (s.connection) watchPeer(s.connection);
  s.on('peerconnection', (data: unknown) => {
    watchPeer((data as { peerconnection?: RTCPeerConnection })?.peerconnection);
  });

  s.on('progress', () => notify({ type: 'progress' }));
  s.on('accepted', () => notify({ type: 'accepted' }));
  s.on('confirmed', () => notify({ type: 'confirmed' }));
  s.on('hold', () => notify({ type: 'hold' }));
  s.on('unhold', () => notify({ type: 'unhold' }));
  s.on('ended', (data: unknown) => {
    notify({ type: 'ended', cause: String((data as { cause?: string })?.cause ?? 'unknown') });
  });
  s.on('failed', (data: unknown) => {
    const payload = data as { cause?: string; message?: { status_code?: number } };
    notify({
      type: 'failed',
      cause: String(payload?.cause ?? 'unknown'),
      statusCode: payload?.message?.status_code,
    });
  });

  const remoteUser = s.remote_identity?.uri?.user ?? '';

  return {
    id: String(s.id ?? remoteUser ?? 'unknown'),
    direction,
    remoteIdentity: remoteUser,
    accept(options) {
      try {
        // No forced codec constraints on answer: the browser's own negotiation is
        // what makes PCMU available to the carrier without a transcode.
        // The answer needs the same STUN/TURN servers as an outgoing call: without
        // them the browser offers only host candidates, and a browser behind NAT
        // (nearly all of them) gets no audio: FreeSWITCH logs "no suitable
        // candidates found" and ends the call with INCOMPATIBLE_DESTINATION.
        s.answer?.({
          mediaConstraints: audioConstraints(options),
          pcConfig: { iceServers: currentIceServers() as RTCIceServer[] },
        });
      } catch (error) {
        log(`accept failed: ${error instanceof Error ? error.message : 'unknown'}`);
      }
    },
    reject(statusCode = 486) {
      try {
        s.terminate?.({ status_code: statusCode, reason_phrase: 'Busy Here' });
      } catch {
        // A call that is already gone cannot be rejected twice.
      }
    },
    terminate() {
      try {
        s.terminate?.();
      } catch {
        // ignore
      }
    },
    hold() {
      try {
        s.hold?.();
      } catch (error) {
        log(`hold failed: ${error instanceof Error ? error.message : 'unknown'}`);
      }
    },
    unhold() {
      try {
        s.unhold?.();
      } catch {
        // ignore
      }
    },
    mute(muted: boolean) {
      try {
        if (muted) s.mute?.();
        else s.unmute?.();
      } catch {
        // ignore
      }
    },
    sendDtmf(digits: string) {
      // RFC 2833/4733 telephone-events in the RTP stream, as the architecture
      // specifies; JsSIP would otherwise default to SIP INFO. INFO stays as the
      // fallback for a browser without an RTCDTMFSender.
      try {
        s.sendDTMF?.(digits, { duration: 120, interToneGap: 80, transportType: 'RFC2833' });
      } catch (error) {
        log(
          `rfc2833 dtmf failed, trying INFO: ${error instanceof Error ? error.message : 'unknown'}`,
        );
        try {
          s.sendDTMF?.(digits, { duration: 120, interToneGap: 80, transportType: 'INFO' });
        } catch (fallback) {
          log(`dtmf failed: ${fallback instanceof Error ? fallback.message : 'unknown'}`);
        }
      }
    },
    async replaceMicrophone(track: MediaStreamTrack) {
      const pc = s.connection;
      const sender = pc?.getSenders().find((candidate) => candidate.track?.kind === 'audio');
      if (!sender) throw new Error('This call has no microphone to replace yet.');
      const previous = sender.track;
      track.enabled = previous ? previous.enabled : true;
      await sender.replaceTrack(track);
      previous?.stop();
    },
    on(listener) {
      listeners.add(listener);
    },
    streams() {
      const pc = s.connection ?? null;
      if (!pc) return { local: null, remote: remoteStream };
      if (remoteStream) {
        const local = new MediaStream();
        for (const sender of pc.getSenders()) if (sender.track) local.addTrack(sender.track);
        return { local, remote: remoteStream };
      }
      const remote = new MediaStream();
      for (const receiver of pc.getReceivers()) {
        if (receiver.track) remote.addTrack(receiver.track);
      }
      const local = new MediaStream();
      for (const sender of pc.getSenders()) {
        if (sender.track) local.addTrack(sender.track);
      }
      return { local, remote };
    },
  };
}
