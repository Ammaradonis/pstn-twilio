import type {
  PstnCallPageDto,
  PstnConversationDto,
  PstnHealthDto,
  PstnMessageDto,
  PstnMessagePageDto,
  PstnNumberDto,
  PstnNumberSyncResultDto,
  PstnProvider,
  PstnRegistrationDto,
  PstnSendMessageInput,
} from '@pstn-twilio/shared';

import { request, requestBlob } from '../../lib/api-client';

/**
 * The API client for the two carrier portals.
 *
 * Built on the console's shared `request` helper so authentication, error
 * normalisation and the 401 → re-authenticate path behave exactly as they do
 * everywhere else in this application — only the origin differs. It is a separate
 * module from `softphone/lib/softphone-api.ts` so that a VoIP.ms page cannot import
 * the BulkVS client by accident, and every path it builds is namespaced by the
 * provider.
 */

/**
 * The origin that serves the two carrier portals.
 *
 * They are NOT served by `VITE_API_BASE_URL`. The Twilio/SignalWire/BulkVS API runs in
 * a Fly organisation the operator's own Fly account cannot administer, so its secrets
 * cannot hold the carrier API keys. The PSTN endpoints therefore have their own
 * deployment (`deploy/pstn-providers.toml`) on their own hostname, and this client is
 * the only thing that talks to it. The default is the production host so a build with
 * no extra configuration still works, exactly as the SignalWire client does.
 */
export const PSTN_API_BASE: string =
  (import.meta.env.VITE_PSTN_API_BASE_URL as string | undefined)?.trim().replace(/\/+$/, '') ||
  'https://pstn-api.bestsoftphone.site/api';

function base(provider: PstnProvider): string {
  return provider === 'VOIPMS' ? '/voipms' : '/telnyx';
}

interface CallOptions {
  method?: 'GET' | 'POST' | 'PATCH';
  body?: unknown;
  query?: Record<string, string | number | boolean | undefined>;
}

/** Every call goes to the PSTN deployment; the shared transport keeps error handling identical. */
function call<T>(path: string, opts: CallOptions = {}): Promise<T> {
  return request<T>(path, { ...opts, baseUrl: PSTN_API_BASE });
}

export interface PstnCardDto {
  provider: PstnProvider;
  numbers: PstnNumberDto[];
  recentCalls: PstnCallPageDto['items'];
  unreadMessages: number;
  devices: Array<{
    id: string;
    name: string;
    platform: string | null;
    linkState: string | null;
    lastSeenAt: string;
  }>;
  health: PstnHealthDto;
}

export interface PstnDiagnosticsDto {
  provider: PstnProvider;
  health: PstnHealthDto;
  config: Array<{ name: string; configured: boolean; shape: string }>;
  webhookEvents: Array<{
    id: string;
    eventType: string;
    signatureValid: boolean;
    processedAt: string | null;
    error: string | null;
    createdAt: string;
  }>;
  devices: number;
}

export interface PstnRecordingDto {
  id: string;
  callId: string | null;
  status: string;
  durationSeconds: number | null;
  contentType: string;
  sizeBytes: number | null;
  startedAt: string | null;
  storedAt: string | null;
  ready: boolean;
}

export function pstnApi(provider: PstnProvider) {
  const root = base(provider);

  return {
    provider,

    bootstrap: () => call<PstnCardDto>(`${root}/bootstrap`),
    health: () => call<PstnHealthDto>(`${root}/health`),
    diagnostics: () => call<PstnDiagnosticsDto>(`${root}/diagnostics`),

    numbers: () => call<PstnNumberDto[]>(`${root}/numbers`),
    number: (numberId: string) => call<PstnNumberDto>(`${root}/numbers/${numberId}`),
    syncNumbers: () => call<PstnNumberSyncResultDto>(`${root}/numbers/sync`, { method: 'POST' }),
    updateNumber: (
      numberId: string,
      patch: { inboundEnabled?: boolean; outboundEnabled?: boolean; friendlyName?: string | null },
    ) => call<PstnNumberDto>(`${root}/numbers/${numberId}`, { method: 'PATCH', body: patch }),

    calls: (params: { cursor?: string; limit?: number; direction?: 'INBOUND' | 'OUTBOUND' } = {}) =>
      call<PstnCallPageDto>(`${root}/calls`, {
        query: { cursor: params.cursor, limit: params.limit, direction: params.direction },
      }),
    call: (callId: string) => call<PstnCallPageDto['items'][number]>(`${root}/calls/${callId}`),

    prepareCall: (input: {
      phoneNumberId: string;
      destinationNumber: string;
      deviceId: string;
      recordCall?: boolean;
    }) =>
      call<{
        provider: PstnProvider;
        intentId: string;
        numberId: string;
        callerIdE164: string;
        destinationE164: string;
        requestUri: string;
        intentHeader: 'X-Softphone-Intent' | 'X-Pstn-Intent';
        expiresAt: string;
        recordCall: boolean;
      }>(`${root}/calls/prepare`, { method: 'POST', body: input }),

    hangup: (callId: string) => call(`${root}/calls/${callId}/hangup`, { method: 'POST' }),
    hold: (callId: string) => call(`${root}/calls/${callId}/hold`, { method: 'POST' }),
    resume: (callId: string) => call(`${root}/calls/${callId}/resume`, { method: 'POST' }),
    dtmf: (callId: string, digits: string) =>
      call(`${root}/calls/${callId}/dtmf`, { method: 'POST', body: { digits } }),
    claim: (callId: string, deviceId: string) =>
      call<{ claimed: boolean; answeringDeviceId: string | null }>(
        `${root}/calls/${callId}/claim`,
        { method: 'POST', body: { deviceId } },
      ),
    decline: (callId: string, deviceId: string) =>
      call(`${root}/calls/${callId}/decline`, { method: 'POST', body: { deviceId } }),

    messages: (params: { cursor?: string; limit?: number } = {}) =>
      call<PstnMessagePageDto>(`${root}/messages`, {
        query: { cursor: params.cursor, limit: params.limit },
      }),
    sendMessage: (input: PstnSendMessageInput) =>
      call<PstnMessageDto>(`${root}/messages`, { method: 'POST', body: input }),
    conversations: () => call<PstnConversationDto[]>(`${root}/conversations`),
    thread: (conversationKey: string) =>
      call<PstnMessageDto[]>(`${root}/conversations/${encodeURIComponent(conversationKey)}`),
    markRead: (conversationKey: string) =>
      call(`${root}/conversations/${encodeURIComponent(conversationKey)}/read`, { method: 'POST' }),

    recordings: () => call<PstnRecordingDto[]>(`${root}/recordings`),
    /** Playback is an authenticated request, so it is fetched as a blob, never linked. */
    recordingMedia: (recordingId: string) =>
      requestBlob(`${root}/recordings/${recordingId}/media`, PSTN_API_BASE),

    mintCredential: (input: { deviceId: string; name?: string; platform?: string }) =>
      call<PstnRegistrationDto>(`${root}/device/credentials`, { method: 'POST', body: input }),
  };
}

export type PstnApi = ReturnType<typeof pstnApi>;
