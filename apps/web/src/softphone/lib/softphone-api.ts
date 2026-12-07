import type {
  ContactDto,
  SoftphoneBootstrapDto,
  SoftphoneCallDto,
  SoftphoneCallPageDto,
  SoftphoneDeviceDto,
  SoftphoneDiagnosticsDto,
  SoftphoneDialCheckDto,
  SoftphoneOutboundPreparationDto,
  SoftphoneProviderStatusDto,
  SoftphoneRecordingDto,
  SoftphoneRegistrationDto,
  SoftphoneSettingsDto,
} from '@pstn-twilio/shared';

import { request } from '../../lib/api-client';

/**
 * The softphone portal's API surface.
 *
 * Built on the shared `request` helper so authentication, error normalisation and the
 * 401 → logout path behave exactly as they do for the console. It is a separate module
 * from `lib/api-client.ts` so the new provider's types never enter the Twilio client.
 */
export const softphoneApi = {
  bootstrap: () => request<SoftphoneBootstrapDto>('/softphone/bootstrap'),

  settings: () => request<SoftphoneSettingsDto>('/softphone/settings'),

  updateSettings: (patch: Partial<SoftphoneSettingsDto>) =>
    request<SoftphoneSettingsDto>('/softphone/settings', { method: 'PATCH', body: patch }),

  dialCheck: (destination: string) =>
    request<SoftphoneDialCheckDto>('/softphone/dial-check', {
      method: 'POST',
      body: { destination },
    }),

  devices: () => request<SoftphoneDeviceDto[]>('/softphone/devices'),

  enrollDevice: (input: { id: string; name?: string; platform?: string; userAgent?: string }) =>
    request<SoftphoneDeviceDto>('/softphone/devices', { method: 'POST', body: input }),

  /**
   * Mints a short-lived SIP credential. The response carries the only copy of the
   * password, so nothing caches it beyond the lifetime of the registration object.
   */
  issueCredential: (deviceId: string) =>
    request<SoftphoneRegistrationDto>(
      `/softphone/devices/${encodeURIComponent(deviceId)}/credentials`,
      { method: 'POST' },
    ),

  touchDevice: (deviceId: string, input: { linkState?: string; name?: string }) =>
    request<{ ok: true }>(`/softphone/devices/${encodeURIComponent(deviceId)}`, {
      method: 'PATCH',
      body: input,
    }),

  revokeDevice: (deviceId: string) =>
    request<{ revoked: true }>(`/softphone/devices/${encodeURIComponent(deviceId)}`, {
      method: 'DELETE',
    }),

  prepareOutbound: (input: {
    phoneNumberId: string;
    destinationNumber: string;
    recordCall?: boolean;
    deviceId: string;
  }) =>
    request<SoftphoneOutboundPreparationDto>('/softphone/calls/prepare', {
      method: 'POST',
      body: {
        phoneNumberId: input.phoneNumberId,
        destinationNumber: input.destinationNumber,
        recordCall: input.recordCall,
        // The intent is bound to this device, so a leaked intent id is useless
        // from anywhere else.
        deviceId: input.deviceId,
      },
    }),

  calls: (params: { cursor?: string; limit?: number; direction?: 'INBOUND' | 'OUTBOUND' } = {}) =>
    request<SoftphoneCallPageDto>('/softphone/calls', {
      query: { cursor: params.cursor, limit: params.limit, direction: params.direction },
    }),

  call: (callId: string) =>
    request<SoftphoneCallDto>(`/softphone/calls/${encodeURIComponent(callId)}`),

  hangup: (callId: string) =>
    request<{ queued: true }>(`/softphone/calls/${encodeURIComponent(callId)}/hangup`, {
      method: 'POST',
    }),

  hold: (callId: string, hold: boolean) =>
    request<{ queued: true }>(`/softphone/calls/${encodeURIComponent(callId)}/hold`, {
      method: 'POST',
      body: { hold },
    }),

  dtmf: (callId: string, digits: string) =>
    request<{ queued: true }>(`/softphone/calls/${encodeURIComponent(callId)}/dtmf`, {
      method: 'POST',
      body: { digits },
    }),

  claim: (callId: string, deviceId: string) =>
    request<{ claimed: boolean; answeringDeviceId: string | null }>(
      `/softphone/calls/${encodeURIComponent(callId)}/claim`,
      { method: 'POST', body: { deviceId } },
    ),

  decline: (callId: string, deviceId: string) =>
    request<{ declined: true }>(`/softphone/calls/${encodeURIComponent(callId)}/decline`, {
      method: 'POST',
      body: { deviceId },
    }),

  recordings: () => request<SoftphoneRecordingDto[]>('/softphone/recordings'),

  markHeard: (recordingId: string) =>
    request<{ heardAt: string }>(`/softphone/recordings/${encodeURIComponent(recordingId)}/heard`, {
      method: 'POST',
    }),

  diagnostics: () => request<SoftphoneDiagnosticsDto>('/softphone/diagnostics'),

  /**
   * The account's existing contacts, read-only. They live in the voice app
   * (`/voice-app/contacts`), which only voice-app accounts may read; nothing here
   * writes to them or keeps a copy.
   */
  contacts: () => request<ContactDto[]>('/voice-app/contacts'),

  providerStatus: () => request<SoftphoneProviderStatusDto>('/softphone/provider-status'),
};
