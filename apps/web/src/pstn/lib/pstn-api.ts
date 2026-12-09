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

import { request } from '../../lib/api-client';

/**
 * The API client for the two carrier portals.
 *
 * Built on the console's shared `request` helper so authentication, error
 * normalisation and the 401 → re-authenticate path behave exactly as they do
 * everywhere else in this application. It is a separate module from
 * `softphone/lib/softphone-api.ts` so that a VoIP.ms page cannot import the BulkVS
 * client by accident, and every path it builds is namespaced by the provider.
 *
 * The base URL already ends in `/api` (`VITE_API_BASE_URL`), so paths here start at
 * `/voipms` or `/telnyx`.
 */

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

function base(provider: PstnProvider): string {
  return provider === 'VOIPMS' ? '/voipms' : '/telnyx';
}

export function pstnApi(provider: PstnProvider) {
  const root = base(provider);

  return {
    provider,

    bootstrap: () => request<PstnCardDto>(`${root}/bootstrap`),
    health: () => request<PstnHealthDto>(`${root}/health`),
    diagnostics: () => request<PstnDiagnosticsDto>(`${root}/diagnostics`),

    numbers: () => request<PstnNumberDto[]>(`${root}/numbers`),
    number: (numberId: string) => request<PstnNumberDto>(`${root}/numbers/${numberId}`),
    syncNumbers: () => request<PstnNumberSyncResultDto>(`${root}/numbers/sync`, { method: 'POST' }),
    updateNumber: (
      numberId: string,
      patch: { inboundEnabled?: boolean; outboundEnabled?: boolean; friendlyName?: string | null },
    ) => request<PstnNumberDto>(`${root}/numbers/${numberId}`, { method: 'PATCH', body: patch }),

    calls: (params: { cursor?: string; limit?: number; direction?: 'INBOUND' | 'OUTBOUND' } = {}) =>
      request<PstnCallPageDto>(`${root}/calls`, {
        query: { cursor: params.cursor, limit: params.limit, direction: params.direction },
      }),
    call: (callId: string) => request<PstnCallPageDto['items'][number]>(`${root}/calls/${callId}`),

    prepareCall: (input: {
      phoneNumberId: string;
      destinationNumber: string;
      deviceId: string;
      recordCall?: boolean;
    }) =>
      request<{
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

    hangup: (callId: string) => request(`${root}/calls/${callId}/hangup`, { method: 'POST' }),
    hold: (callId: string) => request(`${root}/calls/${callId}/hold`, { method: 'POST' }),
    resume: (callId: string) => request(`${root}/calls/${callId}/resume`, { method: 'POST' }),
    dtmf: (callId: string, digits: string) =>
      request(`${root}/calls/${callId}/dtmf`, { method: 'POST', body: { digits } }),
    claim: (callId: string, deviceId: string) =>
      request<{ claimed: boolean; answeringDeviceId: string | null }>(
        `${root}/calls/${callId}/claim`,
        { method: 'POST', body: { deviceId } },
      ),
    decline: (callId: string, deviceId: string) =>
      request(`${root}/calls/${callId}/decline`, { method: 'POST', body: { deviceId } }),

    messages: (params: { cursor?: string; limit?: number } = {}) =>
      request<PstnMessagePageDto>(`${root}/messages`, {
        query: { cursor: params.cursor, limit: params.limit },
      }),
    sendMessage: (input: PstnSendMessageInput) =>
      request<PstnMessageDto>(`${root}/messages`, { method: 'POST', body: input }),
    conversations: () => request<PstnConversationDto[]>(`${root}/conversations`),
    thread: (conversationKey: string) =>
      request<PstnMessageDto[]>(`${root}/conversations/${encodeURIComponent(conversationKey)}`),
    markRead: (conversationKey: string) =>
      request(`${root}/conversations/${encodeURIComponent(conversationKey)}/read`, {
        method: 'POST',
      }),

    recordings: () => request<PstnRecordingDto[]>(`${root}/recordings`),

    mintCredential: (input: { deviceId: string; name?: string; platform?: string }) =>
      request<PstnRegistrationDto>(`${root}/device/credentials`, { method: 'POST', body: input }),
  };
}

export type PstnApi = ReturnType<typeof pstnApi>;
