/**
 * SignalWire SIP transport (JsSIP over WSS to the SignalWire FreeSWITCH).
 *
 * A deliberately SEPARATE copy of the patterns the BulkVS softphone proved in production,
 * not a shared module: the two platforms register to different servers with different
 * credentials, and a change for one must not be able to alter the other. Differences:
 *   - the per-call authorization header is `X-SW-Intent`;
 *   - 183 Session Progress (early media) is told apart from 180 Ringing, so the portal
 *     plays its own ringback only when the carrier sends none;
 *   - the user agent string names the SignalWire portal.
 *
 * Proven constraints kept as they are:
 *   - Session-Expires 120 (FreeSWITCH answers < 120 with 422 and JsSIP does not retry);
 *   - a session JsSIP creates inside `ua.call()` must not be terminated from
 *     `newRTCSession` (that cancelled every outgoing call before its INVITE);
 *   - ICE: send at once on a relay candidate, 1.5 s grace after srflx, 4 s cap
 *     (FreeSWITCH takes no trickle ICE);
 *   - the answer side also gets the TURN servers.
 */

export type SwLinkState =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'disconnected'
  | 'registered'
  | 'unregistered'
  | 'registration-failed';

export interface SwSipCredentials {
  username: string;
  password: string;
  realm: string;
  wssUrl: string;
  expiresAt: string;
  registrationExpirySeconds: number;
}

export interface SwIceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export type SwCallEvent =
  /** 18x. `earlyMedia` is true for a 183 that carried SDP: the carrier's audio is flowing. */
  | { type: 'progress'; statusCode: number; earlyMedia: boolean }
  | { type: 'accepted' }
  | { type: 'confirmed' }
  | { type: 'hold' }
  | { type: 'unhold' }
  | { type: 'ended'; cause: string }
  | { type: 'failed'; cause: string; statusCode?: number; reasonPhrase?: string }
  | { type: 'remote-stream'; stream: MediaStream };

export interface SwCall {
  terminate(): void;
  hold(): void;
  unhold(): void;
  mute(muted: boolean): void;
  sendDtmf(digits: string): void;
  on(listener: (event: SwCallEvent) => void): void;
  peerConnection(): RTCPeerConnection | null;
}

export interface SwTransportEvents {
  linkState: (state: SwLinkState, detail?: string) => void;
  error: (error: { code: string; message: string; statusCode?: number }) => void;
}

export interface SwTransport {
  start(): void;
  stop(): void;
  isRegistered(): boolean;
  call(
    target: string,
    options: { intentId: string; microphoneId?: string | null },
  ): Promise<SwCall>;
  on<K extends keyof SwTransportEvents>(event: K, listener: SwTransportEvents[K]): void;
  setIceServers(servers: SwIceServer[]): void;
}

export const SW_SESSION_TIMER_SECONDS = 120;
export const SW_ICE_RELAY_GRACE_MS = 1500;
export const SW_ICE_MAX_WAIT_MS = 4000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The intent header, or nothing: a value that is not a UUID can never become a header. */
export function swIntentHeaders(intentId: string | undefined): string[] {
  return intentId && UUID.test(intentId) ? [`X-SW-Intent: ${intentId}`] : [];
}

/** Only targets the API minted: `sip:+1NXXNXXXXXX@domain` or `sip:9196@domain`. */
export function isSwSipTarget(target: string): boolean {
  return /^sip:(\+1[2-9]\d{2}[2-9]\d{6}|\d{3,6})@[a-z0-9.-]+$/i.test(target);
}

interface JssipUa {
  start(): void;
  stop(): void;
  call(target: string, options?: unknown): unknown;
  on(event: string, listener: (...args: never[]) => void): void;
  removeAllListeners?(): void;
}
interface JssipModule {
  UA: new (config: Record<string, unknown>) => JssipUa;
  WebSocketInterface: new (url: string) => unknown;
}

type IceCandidateEvent = {
  candidate?: { type?: string | null; candidate?: string } | null;
  ready: () => void;
};
const sessionsWithIcePolicy = new WeakSet<object>();

export function installSwIcePolicy(session: {
  on(event: string, listener: (...args: never[]) => void): void;
}): void {
  if (sessionsWithIcePolicy.has(session)) return;
  sessionsWithIcePolicy.add(session);
  let round: (() => void) | null = null;
  let done = false;
  let grace: ReturnType<typeof setTimeout> | null = null;
  let cap: ReturnType<typeof setTimeout> | null = null;
  const clear = () => {
    if (grace) clearTimeout(grace);
    if (cap) clearTimeout(cap);
    grace = null;
    cap = null;
  };
  session.on('icecandidate', (event: IceCandidateEvent) => {
    if (event.ready !== round) {
      clear();
      round = event.ready;
      done = false;
    }
    if (done) return;
    const finish = () => {
      if (done) return;
      done = true;
      clear();
      event.ready();
    };
    const type =
      event.candidate?.type ?? / typ (\w+)/.exec(event.candidate?.candidate ?? '')?.[1] ?? null;
    if (!cap) cap = setTimeout(finish, SW_ICE_MAX_WAIT_MS);
    if (type === 'relay') finish();
    else if (type === 'srflx' && !grace) grace = setTimeout(finish, SW_ICE_RELAY_GRACE_MS);
  });
  session.on('ended', () => clear());
  session.on('failed', () => clear());
}

export function wrapSwSession(session: unknown, log: (m: string) => void): SwCall {
  const s = session as {
    on(event: string, listener: (...args: never[]) => void): void;
    terminate?(options?: unknown): void;
    hold?(): void;
    unhold?(): void;
    mute?(): void;
    unmute?(): void;
    sendDTMF?(digits: string, options?: unknown): void;
    connection?: RTCPeerConnection | null;
  };
  installSwIcePolicy(s);
  const listeners = new Set<(event: SwCallEvent) => void>();
  const notify = (event: SwCallEvent) => {
    for (const listener of listeners) {
      try {
        listener(event);
      } catch (error) {
        log(`call listener threw: ${error instanceof Error ? error.message : 'unknown'}`);
      }
    }
  };
  const watch = (pc: RTCPeerConnection | null | undefined) => {
    pc?.addEventListener('track', (event: RTCTrackEvent) => {
      if (event.track.kind !== 'audio') return;
      notify({ type: 'remote-stream', stream: event.streams[0] ?? new MediaStream([event.track]) });
    });
  };
  if (s.connection) watch(s.connection);
  s.on('peerconnection', (data: unknown) =>
    watch((data as { peerconnection?: RTCPeerConnection }).peerconnection),
  );
  s.on('progress', (data: unknown) => {
    const response = (data as { response?: { status_code?: number; body?: string } }).response;
    const statusCode = Number(response?.status_code ?? 180);
    notify({
      type: 'progress',
      statusCode,
      earlyMedia: statusCode === 183 && Boolean(response?.body),
    });
  });
  s.on('accepted', () => notify({ type: 'accepted' }));
  s.on('confirmed', () => notify({ type: 'confirmed' }));
  s.on('hold', () => notify({ type: 'hold' }));
  s.on('unhold', () => notify({ type: 'unhold' }));
  s.on('ended', (data: unknown) =>
    notify({ type: 'ended', cause: String((data as { cause?: string }).cause ?? 'unknown') }),
  );
  s.on('failed', (data: unknown) => {
    const payload = data as {
      cause?: string;
      message?: { status_code?: number; reason_phrase?: string };
    };
    notify({
      type: 'failed',
      cause: String(payload.cause ?? 'unknown'),
      statusCode: payload.message?.status_code,
      reasonPhrase: payload.message?.reason_phrase,
    });
  });
  const attempt = (label: string, fn: () => void) => {
    try {
      fn();
    } catch (error) {
      log(`${label} failed: ${error instanceof Error ? error.message : 'unknown'}`);
    }
  };
  return {
    terminate: () => attempt('terminate', () => s.terminate?.()),
    hold: () => attempt('hold', () => s.hold?.()),
    unhold: () => attempt('unhold', () => s.unhold?.()),
    mute: (muted) => attempt('mute', () => (muted ? s.mute?.() : s.unmute?.())),
    sendDtmf: (digits) =>
      attempt('dtmf', () => {
        try {
          s.sendDTMF?.(digits, { duration: 120, interToneGap: 80, transportType: 'RFC2833' });
        } catch {
          s.sendDTMF?.(digits, { duration: 120, interToneGap: 80, transportType: 'INFO' });
        }
      }),
    on: (listener) => listeners.add(listener),
    peerConnection: () => s.connection ?? null,
  };
}

export function createSwTransport(options: {
  credentials: SwSipCredentials;
  iceServers: SwIceServer[];
  log?: (message: string) => void;
}): SwTransport {
  const log = options.log ?? (() => undefined);
  const listeners: { [K in keyof SwTransportEvents]: Set<SwTransportEvents[K]> } = {
    linkState: new Set(),
    error: new Set(),
  };
  let ua: JssipUa | null = null;
  let registered = false;
  let creatingCall = false;
  let iceServers = options.iceServers;

  function emit<K extends keyof SwTransportEvents>(
    event: K,
    ...args: Parameters<SwTransportEvents[K]>
  ): void {
    for (const listener of listeners[event]) {
      try {
        (listener as (...a: unknown[]) => void)(...args);
      } catch {
        // a listener's bug must not break the transport
      }
    }
  }

  function build(module: JssipModule): JssipUa {
    const { credentials } = options;
    const created = new module.UA({
      sockets: [new module.WebSocketInterface(credentials.wssUrl)],
      uri: `sip:${credentials.username}@${credentials.realm}`,
      password: credentials.password,
      display_name: 'SignalWire Softphone',
      register: true,
      register_expires: credentials.registrationExpirySeconds,
      session_timers: true,
      user_agent: 'bestsoftphone-signalwire',
      trace_sip: false,
      pcConfig: { iceServers },
      connection_recovery_min_interval: 2,
      connection_recovery_max_interval: 30,
    });
    created.on('connecting', () => emit('linkState', 'connecting'));
    created.on('connected', () => emit('linkState', 'connected'));
    created.on('disconnected', (data: unknown) => {
      registered = false;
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
      const status = Number(
        (cause as { response?: { status_code?: number } })?.response?.status_code ?? 0,
      );
      const reason = String((cause as { cause?: string })?.cause ?? 'unknown');
      emit('linkState', 'registration-failed', `${reason}${status ? ` (${status})` : ''}`);
      emit('error', {
        code:
          status === 401 || status === 403 || status === 407
            ? 'sip_auth_failed'
            : 'sip_registration_failed',
        statusCode: status || undefined,
        message:
          status === 401 || status === 403 || status === 407
            ? 'The SignalWire call server rejected this device’s credential.'
            : 'Could not register with the SignalWire call server.',
      });
    });
    created.on('newRTCSession', (data: unknown) => {
      const payload = data as {
        session?: { terminate?: (o?: unknown) => void };
        originator?: string;
      };
      if (!payload.session) return;
      if (payload.originator === 'remote') {
        // Inbound calls need an approved DID; until then every one is declined.
        try {
          payload.session.terminate?.({ status_code: 480, reason_phrase: 'Inbound Not Enabled' });
        } catch {
          // ignore
        }
        return;
      }
      if (!creatingCall) log('Ignoring an outgoing session the portal did not create.');
    });
    return created;
  }

  return {
    start() {
      if (ua) return;
      emit('linkState', 'connecting');
      void import('jssip')
        .then((module) => {
          ua = build(module as unknown as JssipModule);
          ua.start();
        })
        .catch((error: unknown) => {
          emit('linkState', 'disconnected');
          emit('error', {
            code: 'sip_library_unavailable',
            message: `The SIP library could not be loaded${error instanceof Error ? `: ${error.message}` : '.'}`,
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
        // already gone
      }
      ua = null;
      emit('linkState', 'idle');
    },
    isRegistered: () => registered,
    async call(target, callOptions) {
      if (!ua) throw new Error('The SIP stack is not started.');
      if (!isSwSipTarget(target))
        throw new Error('Refusing to dial a target the API did not authorize.');
      const headers = swIntentHeaders(callOptions.intentId);
      if (headers.length === 0)
        throw new Error('Refusing to dial without a valid call authorization.');
      let session: unknown;
      creatingCall = true;
      try {
        session = ua.call(target, {
          extraHeaders: headers,
          sessionTimersExpires: SW_SESSION_TIMER_SECONDS,
          mediaConstraints: {
            audio: callOptions.microphoneId
              ? { deviceId: { exact: callOptions.microphoneId } }
              : true,
            video: false,
          },
          pcConfig: { iceServers },
          rtcOfferConstraints: { offerToReceiveAudio: true, offerToReceiveVideo: false },
        });
      } finally {
        creatingCall = false;
      }
      if ((session as { isEnded?: () => boolean }).isEnded?.())
        throw new Error('The call ended before it could be placed.');
      return wrapSwSession(session, log);
    },
    on(event, listener) {
      listeners[event].add(listener);
    },
    setIceServers(servers) {
      iceServers = servers;
    },
  };
}
