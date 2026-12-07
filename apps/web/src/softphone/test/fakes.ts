/**
 * Mocked SIP sessions for the softphone tests. Nothing here talks to JsSIP, a
 * WebSocket or a call server: these tests prove the runtime and the page react
 * correctly to SIP events, not that a real call works. Real registration and
 * media have to be verified in a browser against FreeSWITCH.
 */
import type { SoftphoneBootstrapDto, SoftphoneRegistrationDto } from '@pstn-twilio/shared';
import { vi } from 'vitest';

import type {
  CallMediaOptions,
  RemoteCall,
  RemoteCallEvent,
  SoftphoneTransport,
} from '../lib/sip-transport';

export type FakeCall = RemoteCall & {
  fire: (event: RemoteCallEvent) => void;
  calls: string[];
  acceptedWith: CallMediaOptions | undefined;
};

export function fakeCall(overrides: Partial<RemoteCall> = {}): FakeCall {
  const listeners: Array<(event: RemoteCallEvent) => void> = [];
  const calls: string[] = [];
  const call: FakeCall = {
    id: 'call-1',
    direction: 'outgoing',
    remoteIdentity: '12125550199',
    acceptedWith: undefined,
    accept(options) {
      call.acceptedWith = options;
      calls.push('accept');
    },
    reject: (status) => calls.push(`reject:${status ?? ''}`),
    terminate: () => calls.push('terminate'),
    hold: () => calls.push('hold'),
    unhold: () => calls.push('unhold'),
    mute: (muted: boolean) => calls.push(muted ? 'mute' : 'unmute'),
    sendDtmf: (digits: string) => calls.push(`dtmf:${digits}`),
    replaceMicrophone: async () => {
      calls.push('replace-mic');
    },
    on: (listener) => listeners.push(listener),
    streams: () => ({ local: null, remote: null }),
    fire: (event) => listeners.forEach((listener) => listener(event)),
    calls,
    ...overrides,
  };
  return call;
}

export type FakeTransport = SoftphoneTransport & {
  fireLink: (state: string, detail?: string) => void;
  fireIncoming: (incoming: RemoteCall) => void;
  fireError: (error: { code: string; message: string }) => void;
  invited: Array<{ uri: string; options?: CallMediaOptions }>;
  registrations: number;
  started: boolean;
  stopped: number;
  registered: boolean;
};

export function fakeTransport(
  call: RemoteCall,
  options: { autoRegister?: boolean } = {},
): FakeTransport {
  const listeners = new Map<string, Set<(...args: never[]) => void>>();
  const fire = (event: string, ...args: unknown[]) => {
    for (const listener of listeners.get(event) ?? []) {
      (listener as unknown as (...a: unknown[]) => void)(...args);
    }
  };
  const transport: FakeTransport = {
    started: false,
    stopped: 0,
    registered: false,
    invited: [],
    registrations: 0,
    start() {
      transport.started = true;
      // A real stack reports these asynchronously; so does this one, unless the
      // test is about the window before registration.
      if (options.autoRegister !== false) {
        queueMicrotask(() => {
          transport.fireLink('connected');
          transport.fireLink('registered');
        });
      }
    },
    stop() {
      transport.started = false;
      transport.stopped += 1;
      transport.registered = false;
    },
    register() {
      transport.registrations += 1;
    },
    unregister() {
      transport.registered = false;
    },
    isRegistered: () => transport.registered,
    async call(uri, callOptions) {
      transport.invited.push({ uri, options: callOptions });
      return call;
    },
    on(event, listener) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(listener as (...args: never[]) => void);
    },
    off(event, listener) {
      listeners.get(event)?.delete(listener as (...args: never[]) => void);
    },
    setIceServers() {
      /* no-op */
    },
    fireLink(state, detail) {
      if (state === 'registered') transport.registered = true;
      if (state === 'disconnected' || state === 'unregistered' || state === 'registration-failed')
        transport.registered = false;
      fire('linkState', state, detail);
    },
    fireIncoming(incoming) {
      fire('incoming', incoming);
    },
    fireError(error) {
      fire('error', error);
    },
  };
  return transport;
}

export const CALLER_ID = {
  id: '11111111-1111-4111-8111-111111111111',
  provider: 'BULKVS' as const,
  phoneNumberE164: '+16672206726',
  friendlyName: 'Main',
  countryCode: 'US',
  capabilitiesVoice: true,
  capabilitiesSms: false,
  e911Enabled: false,
  stirShakenEnabled: false,
  recordingPolicy: 'off' as const,
  inboundEnabled: true,
  outboundEnabled: true,
  active: true,
};

export const BOOTSTRAP_READY: SoftphoneBootstrapDto = {
  ready: true,
  blockedBy: [],
  settings: {
    enabled: true,
    ringSeconds: 25,
    doNotDisturb: false,
    doNotDisturbUntil: null,
    voicemailEnabled: true,
    voicemailMaxSeconds: 120,
    maxConcurrentCalls: 2,
    maxCallMinutes: 60,
    maxDailyMinutes: 300,
    deviceLimit: 8,
    recordingEnabled: false,
  },
  numbers: [CALLER_ID],
  devices: [],
  registration: null,
  emergencyNotice: 'Emergency calling is not available on this line.',
  dialingScope: 'nanpa',
  providerLabel: 'FreeSWITCH + BulkVS',
};

export function credentials(
  overrides: Partial<SoftphoneRegistrationDto> = {},
): SoftphoneRegistrationDto {
  return {
    deviceId: 'device-abcdefgh',
    username: 'sp_ABCDEFGHIJKLMNOP',
    password: 'not-a-real-password',
    realm: 'softphone.internal',
    wssUrl: 'wss://sip.example.test',
    expiresAt: new Date(Date.now() + 12 * 3_600_000).toISOString(),
    codecPreferences: ['PCMU', 'OPUS'],
    iceServers: [],
    iceCredentialTtlSeconds: 3600,
    registrationExpirySeconds: 300,
    keepaliveSeconds: 20,
    ...overrides,
  };
}

export const PREPARED = {
  intentId: 'intent-1',
  phoneNumberId: CALLER_ID.id,
  callerIdE164: '+16672206726',
  destinationE164: '+12125550199',
  requestUri: 'sip:12125550199@softphone.internal',
  expiresAt: new Date(Date.now() + 120_000).toISOString(),
  recordCall: false,
};

/** A microphone that is allowed, as jsdom has none. */
export function grantMicrophone() {
  const getUserMedia = vi.fn(async () => ({
    getTracks: () => [{ stop: () => undefined }],
    getAudioTracks: () => [{ stop: () => undefined, enabled: true }],
  }));
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia,
      enumerateDevices: vi.fn(async () => [
        { kind: 'audioinput', deviceId: 'default', label: 'Default', groupId: 'g' },
        { kind: 'audioinput', deviceId: 'mic-headset', label: 'Headset microphone', groupId: 'g' },
        { kind: 'audiooutput', deviceId: 'default', label: 'Default', groupId: 'g' },
      ]),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    },
  });
  return { getUserMedia };
}

/** A microphone the browser refuses, with the DOMException name it would use. */
export function refuseMicrophone(name: string): void {
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia: async () => {
        const error = new Error('refused');
        error.name = name;
        throw error;
      },
    },
  });
}
