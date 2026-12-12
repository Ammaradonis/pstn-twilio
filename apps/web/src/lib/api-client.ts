import type {
  AiCallDto,
  AiCallingConfigDto,
  AiInboundMode,
  AiInboundStatusDto,
  StartAiCallInput,
  AuditLogDto,
  AvailableNumberDto,
  CallAudioReportDto,
  CallDto,
  CallRecordingDto,
  DiagnosticReportDto,
  HealthStatusDto,
  LastDialDto,
  NumberSearchInput,
  OutboundCallAnalyticsDto,
  OutboundCallPreparationDto,
  PaginatedDto,
  PhoneNumberDto,
  PurchaseNumberInput,
  RecordingPreferenceDto,
  SendMessageInput,
  EmailBouncesDto,
  EmailFinderStatusDto,
  FbGroupsStatusDto,
  MetaAdFilterMode,
  MetaAdFilterResultDto,
  MetaAdsStatusDto,
  PushCallResultDto,
  SheetsConnectionStatusDto,
  SheetsFollowUpDto,
  SheetsFollowUpMessageDto,
  SheetsPortal,
  SheetsSpreadsheetDto,
  SheetsStatusDto,
  SheetsMorePhoneNumbersDto,
  SheetsTimeZoneCheckDto,
  SheetDialListDto,
  SheetTabDto,
  SmsCampaignDto,
  JobHost,
  JobsDto,
  SmsCampaignTestResultDto,
  SmsCampaignUpdateInput,
  SmsMessageDto,
  UserDto,
  VoicemailDto,
  VoicemailDropDto,
  VoicemailDropResultDto,
  VoiceTokenDto,
  WhatsAppPreviewDto,
  WhatsAppSettingsDto,
  WhatsAppStartDto,
  WhatsAppStatusDto,
} from '@pstn-twilio/shared';

import { env } from './env';

const BASE_URL = env.VITE_API_BASE_URL;
const TOKEN_STORAGE_KEY = 'pstn-twilio.token';
export const AUTH_EXPIRED_EVENT = 'pstn-twilio.auth-expired';

export function getToken(): string | null {
  if (typeof window === 'undefined') return null;
  return window.localStorage.getItem(TOKEN_STORAGE_KEY);
}

export function setToken(token: string | null): void {
  if (typeof window === 'undefined') return;
  if (token) {
    window.localStorage.setItem(TOKEN_STORAGE_KEY, token);
  } else {
    window.localStorage.removeItem(TOKEN_STORAGE_KEY);
  }
}

function handleAuthFailure(status: number): void {
  if (status !== 401) return;
  setToken(null);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(AUTH_EXPIRED_EVENT));
  }
}

/**
 * The browser's IANA time zone, e.g. "Europe/Vienna". The API picks the Twilio
 * voice edge from it, so a caller in the EU does not have their audio relayed
 * through the United States.
 */
export function browserTimeZone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
}

interface RequestOptions {
  timeoutMs?: number;
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /**
   * Overrides the API origin for this call. Additive and defaulted, so every existing
   * caller keeps using `VITE_API_BASE_URL` untouched.
   *
   * It exists because the two carrier portals are served by a separate API deployment
   * (`deploy/pstn-providers.toml`): the application they would otherwise call is in a
   * Fly organisation the operator cannot administer, so its secrets cannot hold the
   * carrier keys. One shared transport, two origins, no second error-handling path.
   */
  baseUrl?: string;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly payload?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

function buildQuery(query: RequestOptions['query']): string {
  if (!query) return '';
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === '') continue;
    params.set(key, String(value));
  }
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

/**
 * A request that never reached the API: the timeout fired or the network was
 * down. The browser's own wording ("signal timed out") tells the user nothing,
 * so it is replaced with what happened and what to do about it.
 */
function transportError(err: unknown, what: string, timeoutMs?: number): ApiError {
  const name = err instanceof Error ? err.name : '';
  const timedOut = name === 'AbortError' || name === 'TimeoutError';
  if (timedOut) {
    const seconds = timeoutMs ? ` after ${Math.round(timeoutMs / 1000)}s` : '';
    return new ApiError(
      0,
      `The API did not answer${seconds} (${what}). It may still be waking up; try again in a moment.`,
    );
  }
  const detail = err instanceof Error && err.message ? ` ${err.message}` : '';
  return new ApiError(0, `Could not reach the API (${what}).${detail}`);
}

async function send(url: string, init: RequestInit, what: string, timeoutMs?: number) {
  try {
    return await fetch(url, {
      ...init,
      ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
    });
  } catch (err) {
    throw transportError(err, what, timeoutMs);
  }
}

export async function request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  const token = getToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';

  const res = await send(
    `${opts.baseUrl ?? BASE_URL}${path}${buildQuery(opts.query)}`,
    {
      method: opts.method ?? 'GET',
      credentials: 'include',
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    },
    `${opts.method ?? 'GET'} ${path}`,
    opts.timeoutMs,
  );

  if (!res.ok) {
    let payload: unknown = null;
    let message = `${opts.method ?? 'GET'} ${path} failed: ${res.status}`;
    try {
      payload = await res.json();
      const m = (payload as { message?: unknown })?.message;
      if (typeof m === 'string') message = m;
      else if (Array.isArray(m) && typeof m[0] === 'string') message = m[0];
    } catch {
      // empty/non-json body — keep default message
    }
    handleAuthFailure(res.status);
    throw new ApiError(res.status, message, payload);
  }

  if (res.status === 204) return undefined as T;
  // NestJS sends a handler's `null` as a 200 with an empty body.
  const text = await res.text();
  return (text ? JSON.parse(text) : null) as T;
}

// Sends a file as the raw request body, e.g. a call recorded in the browser.
export async function requestUpload<T>(
  path: string,
  file: Blob,
  opts: Pick<RequestOptions, 'query' | 'timeoutMs' | 'baseUrl'> = {},
): Promise<T> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': file.type || 'application/octet-stream',
  };
  const token = getToken();
  if (token) headers.Authorization = `Bearer ${token}`;

  const res = await send(
    `${opts.baseUrl ?? BASE_URL}${path}${buildQuery(opts.query)}`,
    {
      method: 'POST',
      credentials: 'include',
      headers,
      body: file,
    },
    `POST ${path}`,
    opts.timeoutMs,
  );

  if (!res.ok) {
    let payload: unknown = null;
    let message = `POST ${path} failed: ${res.status}`;
    try {
      payload = await res.json();
      const m = (payload as { message?: unknown })?.message;
      if (typeof m === 'string') message = m;
      else if (Array.isArray(m) && typeof m[0] === 'string') message = m[0];
    } catch {
      // empty/non-json body — keep default message
    }
    handleAuthFailure(res.status);
    throw new ApiError(res.status, message, payload);
  }
  return (await res.json()) as T;
}

export async function requestBlob(path: string, baseUrl?: string): Promise<Blob> {
  const headers: Record<string, string> = { Accept: 'audio/mpeg' };
  const token = getToken();
  if (token) headers.Authorization = `Bearer ${token}`;

  const res = await send(
    `${baseUrl ?? BASE_URL}${path}`,
    {
      method: 'GET',
      credentials: 'include',
      headers,
    },
    `GET ${path}`,
  );

  if (!res.ok) {
    let message = `GET ${path} failed: ${res.status}`;
    try {
      const payload = await res.json();
      const m = (payload as { message?: unknown })?.message;
      if (typeof m === 'string') message = m;
      else if (Array.isArray(m) && typeof m[0] === 'string') message = m[0];
    } catch {
      // empty/non-json body — keep default message
    }
    handleAuthFailure(res.status);
    throw new ApiError(res.status, message);
  }

  return res.blob();
}

export interface CountryOption {
  countryCode: string;
  country: string;
  beta: boolean;
}

export interface LoginResponse {
  token: string;
  user: UserDto;
}

export const api = {
  health: Object.assign(() => request<HealthStatusDto>('/health'), {
    db: () => request<HealthStatusDto>('/health/db'),
    redis: () => request<HealthStatusDto>('/health/redis'),
    twilio: () => request<HealthStatusDto>('/health/twilio'),
  }),

  auth: {
    login: (email: string, password: string) =>
      request<LoginResponse>('/auth/login', { method: 'POST', body: { email, password } }),
    me: () => request<UserDto>('/auth/me'),
    logout: () => request<{ message: string }>('/auth/logout', { method: 'POST' }),
    changePassword: (oldPassword: string, newPassword: string) =>
      request<{ message: string }>('/auth/change-password', {
        method: 'POST',
        body: { oldPassword, newPassword },
      }),
  },

  numbers: {
    countries: () => request<CountryOption[]>('/phone-number-options/countries'),
    search: (input: Partial<NumberSearchInput>) =>
      request<AvailableNumberDto[]>('/numbers/available', { query: input as never }),
    purchase: (input: PurchaseNumberInput) =>
      request<PhoneNumberDto>('/numbers/purchase', { method: 'POST', body: input }),
    list: () => request<PhoneNumberDto[]>('/numbers'),
    get: (id: string) => request<PhoneNumberDto>(`/numbers/${id}`),
    update: (
      id: string,
      input: { friendlyName?: string; active?: boolean; inboundCallsEnabled?: boolean },
    ) => request<PhoneNumberDto>(`/numbers/${id}`, { method: 'PATCH', body: input }),
    configureWebhooks: (id: string) =>
      request<PhoneNumberDto>(`/numbers/${id}/configure-webhooks`, { method: 'POST' }),
    sync: (id: string) => request<PhoneNumberDto>(`/numbers/${id}/sync`, { method: 'POST' }),
    release: (id: string) => request<PhoneNumberDto>(`/numbers/${id}/release`, { method: 'POST' }),
    deactivate: (id: string) =>
      request<PhoneNumberDto>(`/numbers/${id}/deactivate`, { method: 'POST' }),
  },

  messages: {
    list: (numberId: string, opts?: { cursor?: string; limit?: number }) =>
      request<PaginatedDto<SmsMessageDto>>(`/numbers/${numberId}/messages`, {
        query: { cursor: opts?.cursor, limit: opts?.limit },
      }),
    get: (numberId: string, messageId: string) =>
      request<SmsMessageDto>(`/numbers/${numberId}/messages/${messageId}`),
    send: (numberId: string, input: SendMessageInput) =>
      request<SmsMessageDto>(`/numbers/${numberId}/messages`, { method: 'POST', body: input }),
    retry: (numberId: string, messageId: string) =>
      request<SmsMessageDto>(`/numbers/${numberId}/messages/${messageId}/retry`, {
        method: 'POST',
      }),
    search: (input: {
      query?: string;
      from?: string;
      to?: string;
      direction?: 'INBOUND' | 'OUTBOUND';
      limit?: number;
    }) => request<SmsMessageDto[]>('/messages/search', { query: input }),
  },

  calls: {
    list: (
      numberId: string,
      opts?: {
        cursor?: string;
        limit?: number;
        direction?: string;
        status?: string;
        since?: string;
        hasRecordings?: boolean;
      },
    ) =>
      request<PaginatedDto<CallDto>>(`/numbers/${numberId}/calls`, {
        query: opts as never,
      }),
    get: (numberId: string, callId: string) =>
      request<CallDto>(`/numbers/${numberId}/calls/${callId}`),
    // Null until Twilio has picked up the call placed from this outbound intent.
    byOutboundIntent: (numberId: string, outboundIntentId: string) =>
      request<CallDto | null>(`/numbers/${numberId}/outbound-intents/${outboundIntentId}/call`, {
        timeoutMs: 5_000,
      }),
    lastDial: (numberId: string, destination: string) =>
      request<LastDialDto | null>(`/numbers/${numberId}/last-dial`, {
        query: { destination },
      }),
    // The number this line dialled most recently, for the Recall button.
    lastDialed: (numberId: string) =>
      request<LastDialDto | null>(`/numbers/${numberId}/last-dialed`, {
        timeoutMs: 8_000,
      }),
    outboundAnalytics: (numberId: string, days = 30) =>
      request<OutboundCallAnalyticsDto>(`/numbers/${numberId}/calls/analytics`, {
        query: { days },
      }),
    hangup: (callId: string) => request<CallDto>(`/calls/${callId}/hangup`, { method: 'POST' }),
    recordingMedia: (numberId: string, callId: string, recordingId: string) =>
      requestBlob(`/numbers/${numberId}/calls/${callId}/recordings/${recordingId}/media`),
    addNote: (callId: string, note: string) =>
      request<{ callId: string; note: string; createdAt: string }>(`/calls/${callId}/notes`, {
        method: 'POST',
        body: { note },
      }),
    // The browser's audio report for a finished Twilio call (levels only, never audio).
    reportAudio: (body: CallAudioReportDto) =>
      request<{ recorded: true; callId: string }>('/calls/audio-report', {
        method: 'POST',
        body,
        timeoutMs: 8_000,
      }),
  },

  recordings: {
    // A call recorded in the browser. uploadId is chosen by the browser so a
    // retried upload is recognized instead of stored twice.
    uploadBrowser: (
      input: { uploadId: string; callSid: string; startedAt: string; durationSeconds: number },
      audio: Blob,
    ) =>
      requestUpload<CallRecordingDto>('/recordings/browser', audio, {
        query: input,
        timeoutMs: 120_000,
      }),
    // Has Twilio record the rest of a live call as a backup copy.
    startTwilioBackup: (callSid: string) =>
      request<{ recordingSid: string | null; alreadyRecording: boolean }>(
        '/recordings/twilio-backup',
        { method: 'POST', body: { callSid } },
      ),
  },

  // The message the Dial page's "Drop voicemail" button leaves on a call.
  voicemailDrop: {
    get: () => request<VoicemailDropDto | null>('/voicemail-drop'),
    save: (audioBase64: string, durationMs: number) =>
      request<VoicemailDropDto>('/voicemail-drop', {
        method: 'PUT',
        body: { audioBase64, contentType: 'audio/wav', durationMs },
        timeoutMs: 60_000,
      }),
    remove: () => request<void>('/voicemail-drop', { method: 'DELETE' }),
    audio: () => requestBlob('/voicemail-drop/audio'),
    // Plays the message to the callee of this live outbound call (the
    // browser's CallSid) and ends the browser's side.
    drop: (callSid: string) =>
      request<VoicemailDropResultDto>('/voicemail-drop/drop', {
        method: 'POST',
        body: { callSid },
        timeoutMs: 15_000,
      }),
  },

  // The cold SMS campaign to called leads, sent from the toll-free line.
  smsCampaign: {
    get: () => request<SmsCampaignDto>('/sms-campaign'),
    update: (input: SmsCampaignUpdateInput) =>
      request<SmsCampaignDto>('/sms-campaign', { method: 'PUT', body: input }),
    test: (to: string) =>
      request<SmsCampaignTestResultDto>('/sms-campaign/test', {
        method: 'POST',
        body: { to },
        timeoutMs: 20_000,
      }),
  },

  voicemail: {
    list: (opts?: { cursor?: string; limit?: number }) =>
      request<PaginatedDto<VoicemailDto>>('/voicemail', {
        query: { cursor: opts?.cursor, limit: opts?.limit },
      }),
    media: (recordingId: string) => requestBlob(`/voicemail/${recordingId}/media`),
  },

  aiCalls: {
    config: () => request<AiCallingConfigDto>('/ai-calls/config'),
    list: (limit = 10) => request<AiCallDto[]>('/ai-calls', { query: { limit } }),
    get: (id: string) => request<AiCallDto>(`/ai-calls/${id}`),
    start: (input: StartAiCallInput) =>
      request<AiCallDto>('/ai-calls', { method: 'POST', body: input }),
    inbound: () => request<AiInboundStatusDto>('/ai-calls/inbound'),
    setInbound: (mode: AiInboundMode) =>
      request<AiInboundStatusDto>('/ai-calls/inbound', { method: 'PUT', body: { mode } }),
    queue: () => request<AiCallDto[]>('/ai-calls/queue'),
    removeFromQueue: (id: string) => request<void>(`/ai-calls/${id}`, { method: 'DELETE' }),
    clearQueue: () => request<{ removed: number }>('/ai-calls/queue', { method: 'DELETE' }),
    recording: (id: string) => requestBlob(`/ai-calls/${id}/recording`),
    pressKeys: (id: string, keys: string) =>
      request<{ sent: true }>(`/ai-calls/${id}/keypad`, { method: 'POST', body: { keys } }),
  },

  googleCalendar: {
    connectUrl: () => request<{ url: string }>('/integrations/google-calendar/connect-url'),
    disconnect: () => request<void>('/integrations/google-calendar', { method: 'DELETE' }),
  },

  voice: {
    recordingPreference: (numberId: string) =>
      request<RecordingPreferenceDto>(`/voice/numbers/${numberId}/recording-preference`),
    setRecordingPreference: (numberId: string, recordCall: boolean) =>
      request<RecordingPreferenceDto>(`/voice/numbers/${numberId}/recording-preference`, {
        method: 'PUT',
        body: { recordCall },
      }),
    token: (numberId?: string) =>
      request<VoiceTokenDto>('/voice/token', {
        method: 'POST',
        body: { numberId },
        // The Device cannot register without it; a cold API must not turn into
        // "signal timed out" while it is still signing.
        timeoutMs: 20_000,
      }),
    identity: (numberId?: string) =>
      request<{ identity: string }>('/voice/identity', {
        query: numberId ? { numberId } : undefined,
      }),
    deviceConfig: () =>
      request<Record<string, unknown>>('/voice/device-config', {
        // The browser's own zone decides which Twilio edge carries the call's
        // audio; sent as the nearest-edge hint rather than guessed server-side.
        query: { tz: browserTimeZone() },
        timeoutMs: 10_000,
      }),
    prepareOutbound: (selectedNumberId: string, destinationNumber: string, recordCall?: boolean) =>
      request<OutboundCallPreparationDto>('/calls/prepare-outbound', {
        method: 'POST',
        body: { selectedNumberId, destinationNumber, recordCall },
        // The status push and the call itself are quick, but a cold API (or a
        // slow Twilio number check) must not fail the call with "signal timed
        // out" while it is still working.
        timeoutMs: 30_000,
      }),
  },

  diagnostics: {
    report: () => request<DiagnosticReportDto>('/diagnostics'),
    settings: () =>
      request<{
        webhooks: {
          outboundVoiceUrl: string;
          outboundVoiceFallbackUrl: string;
          voiceUrl: string;
          voiceFallbackUrl: string;
          statusCallback: string;
          smsUrl: string;
          smsFallbackUrl: string;
        };
        defaultCountry: string;
        twilioAccountSid: string;
        webhookBaseUrl: string;
      }>('/settings'),
    validateTwilio: () => request<{ status: 'ok' | 'down' }>('/settings/twilio/validate'),
    syncTwilio: () =>
      request<{ status: 'ok' | 'down' }>('/settings/twilio/sync', { method: 'POST' }),
  },

  auditLogs: {
    list: (opts?: { cursor?: string; limit?: number; action?: string; entityType?: string }) =>
      request<PaginatedDto<AuditLogDto>>('/audit-logs', {
        query: opts as never,
      }),
  },

  sheets: {
    /** Both Google connections; `portals` has one entry per account. */
    status: () => request<SheetsConnectionStatusDto>('/sheets/status'),
    /**
     * The consent URL for one Google account. "default" is the martial-arts
     * account, "magenta" the job portal's; each has its own OAuth client, so the
     * portal must be named.
     */
    connectUrl: (portal: SheetsPortal = 'default') =>
      request<{ url: string }>(`/sheets/connect-url?portal=${portal}`),
    disconnect: (portal: SheetsPortal = 'default') =>
      request<{ ok: true }>(`/sheets?portal=${portal}`, { method: 'DELETE' }),
    /** The Drive list is per account, so the picker names the portal it works as. */
    listSpreadsheets: (portal: SheetsPortal = 'default') =>
      request<SheetsSpreadsheetDto[]>(`/sheets/spreadsheets?portal=${portal}`),
    listTabs: (spreadsheetId: string, portal?: SheetsPortal) =>
      request<SheetTabDto[]>(
        `/sheets/tabs/${encodeURIComponent(spreadsheetId)}${portal ? `?portal=${portal}` : ''}`,
      ),
    dialList: (spreadsheetId: string, sheetTitle: string) =>
      request<SheetDialListDto>(
        `/sheets/dial-list/${encodeURIComponent(spreadsheetId)}?tab=${encodeURIComponent(sheetTitle)}`,
      ),
    push: (body: PushCallResultDto) =>
      request<SheetsStatusDto>('/sheets/push', { method: 'POST', body }),
    followUps: () => request<SheetsFollowUpDto[]>('/sheets/follow-ups'),
    cancelFollowUp: (id: string) =>
      request<{ ok: true }>(`/sheets/follow-ups/${encodeURIComponent(id)}/cancel`, {
        method: 'POST',
      }),
    timezoneCheck: () =>
      request<SheetsTimeZoneCheckDto>('/sheets/timezone-check', { method: 'POST' }),
    /** Give every tab of "U.S. Conquest" the Phone Hunter's morePhoneNumbers column. */
    morePhoneNumbers: () =>
      request<SheetsMorePhoneNumbersDto>('/sheets/more-phone-numbers', { method: 'POST' }),
    followUpMessage: (id: string) =>
      request<SheetsFollowUpMessageDto>(`/sheets/follow-ups/${encodeURIComponent(id)}/message`),
    markFollowUpSent: (id: string) =>
      request<{ ok: true }>(`/sheets/follow-ups/${encodeURIComponent(id)}/sent`, {
        method: 'POST',
      }),
  },

  emailFinder: {
    start: (spreadsheetId: string, sheetTitle: string) =>
      request<EmailFinderStatusDto>('/email-finder/start', {
        method: 'POST',
        body: { spreadsheetId, sheetTitle },
      }),
    status: (spreadsheetId: string, sheetTitle: string) =>
      request<EmailFinderStatusDto>('/email-finder/status', {
        query: { spreadsheetId, sheetTitle },
      }),
    setRunning: (jobId: string, action: 'pause' | 'resume' | 'cancel') =>
      request<EmailFinderStatusDto>(`/email-finder/${encodeURIComponent(jobId)}/${action}`, {
        method: 'POST',
      }),
  },

  /**
   * Deepen: more addresses for the tab's rows that already have one. A switch:
   * `start` turns it on (and queues rows that gained an address since), pausing
   * the job turns it off. Its rows wait behind every other finder row.
   */
  deepen: {
    start: (spreadsheetId: string, sheetTitle: string) =>
      request<EmailFinderStatusDto>('/email-finder/deepen', {
        method: 'POST',
        body: { spreadsheetId, sheetTitle },
      }),
    status: (spreadsheetId: string, sheetTitle: string) =>
      request<EmailFinderStatusDto>('/email-finder/deepen/status', {
        query: { spreadsheetId, sheetTitle },
      }),
    setRunning: (jobId: string, action: 'pause' | 'resume') =>
      request<EmailFinderStatusDto>(`/email-finder/${encodeURIComponent(jobId)}/${action}`, {
        method: 'POST',
      }),
  },

  /**
   * Phone Hunter: the numbers a school publishes beyond its phoneNumber cell,
   * written into the tab's morePhoneNumbers column. A switch like Deepen:
   * `start` turns it on (and queues rows that gained a number since), pausing
   * the job turns it off. Its rows wait behind the address hunt.
   */
  phoneHunter: {
    start: (spreadsheetId: string, sheetTitle: string) =>
      request<EmailFinderStatusDto>('/email-finder/phones', {
        method: 'POST',
        body: { spreadsheetId, sheetTitle },
      }),
    status: (spreadsheetId: string, sheetTitle: string) =>
      request<EmailFinderStatusDto>('/email-finder/phones/status', {
        query: { spreadsheetId, sheetTitle },
      }),
    setRunning: (jobId: string, action: 'pause' | 'resume') =>
      request<EmailFinderStatusDto>(`/email-finder/${encodeURIComponent(jobId)}/${action}`, {
        method: 'POST',
      }),
  },

  /**
   * WhatsApp outreach on the A20e: a run per tab, one thread per (row, number),
   * each with its wa.me link and its tag's four-DM sequence. The limits are the
   * user's own, and the phone only sends while the run is RUNNING and sendable.
   */
  whatsapp: {
    settings: () => request<WhatsAppSettingsDto>('/whatsapp/settings'),
    saveSettings: (body: Partial<WhatsAppSettingsDto>) =>
      request<WhatsAppSettingsDto>('/whatsapp/settings', { method: 'PUT', body }),
    start: (body: WhatsAppStartDto) =>
      request<WhatsAppStatusDto>('/whatsapp/start', { method: 'POST', body }),
    status: (spreadsheetId: string, sheetTitle: string) =>
      request<WhatsAppStatusDto>('/whatsapp/status', { query: { spreadsheetId, sheetTitle } }),
    preview: (spreadsheetId: string, sheetTitle: string, tag: string) =>
      request<WhatsAppPreviewDto>('/whatsapp/preview', {
        query: { spreadsheetId, sheetTitle, tag },
      }),
    setRunStatus: (runId: string, action: 'pause' | 'resume' | 'cancel') =>
      request<WhatsAppStatusDto>(`/whatsapp/${encodeURIComponent(runId)}/${action}`, {
        method: 'POST',
      }),
    retryThread: (threadId: string) =>
      request<WhatsAppStatusDto>(`/whatsapp/threads/${encodeURIComponent(threadId)}/retry`, {
        method: 'POST',
      }),
  },

  /** Addresses outreach email no longer goes to: they hard-bounced. */
  bounces: {
    list: () => request<EmailBouncesDto>('/sheets/bounces'),
    allow: (address: string) =>
      request<{ ok: true }>(`/sheets/bounces/${encodeURIComponent(address)}`, {
        method: 'DELETE',
      }),
  },

  /**
   * Social-column enrichment: a separate job from the address hunt, so both can
   * run for the same tab. It fills facebook/instagram/youtube/twitter/linkedin/
   * tiktok and replaces whatever is there with the verified profile.
   */
  socialEnrichment: {
    start: (spreadsheetId: string, sheetTitle: string) =>
      request<EmailFinderStatusDto>('/email-finder/enrich', {
        method: 'POST',
        body: { spreadsheetId, sheetTitle },
      }),
    status: (spreadsheetId: string, sheetTitle: string) =>
      request<EmailFinderStatusDto>('/email-finder/enrich/status', {
        query: { spreadsheetId, sheetTitle },
      }),
    setRunning: (jobId: string, action: 'pause' | 'resume' | 'cancel') =>
      request<EmailFinderStatusDto>(`/email-finder/${encodeURIComponent(jobId)}/${action}`, {
        method: 'POST',
      }),
  },

  /**
   * School profiles: the facts behind the three personalised sentences the
   * Status cell carries after a call. A separate finder job from the address
   * hunt and the social enrichment; it writes no sheet column, so it is safe to
   * run while the others do.
   */
  personalisation: {
    start: (spreadsheetId: string, sheetTitle: string) =>
      request<EmailFinderStatusDto>('/email-finder/profile', {
        method: 'POST',
        body: { spreadsheetId, sheetTitle },
      }),
    status: (spreadsheetId: string, sheetTitle: string) =>
      request<EmailFinderStatusDto>('/email-finder/profile/status', {
        query: { spreadsheetId, sheetTitle },
      }),
    setRunning: (jobId: string, action: 'pause' | 'resume' | 'cancel') =>
      request<EmailFinderStatusDto>(`/email-finder/${encodeURIComponent(jobId)}/${action}`, {
        method: 'POST',
      }),
  },

  /**
   * Facebook groups: one rolling run, driven by the worker on the PC. Starting
   * it is idempotent — an open run is resumed rather than duplicated.
   */
  fbGroups: {
    start: () => request<FbGroupsStatusDto>('/fb-groups/start', { method: 'POST' }),
    status: () => request<FbGroupsStatusDto>('/fb-groups/status'),
    setRunning: (runId: string, action: 'pause' | 'resume' | 'cancel') =>
      request<FbGroupsStatusDto>(`/fb-groups/${encodeURIComponent(runId)}/${action}`, {
        method: 'POST',
      }),
  },

  /**
   * Meta Ads Library prospecting: the worker on the PC uploads every verified
   * school↔ad pair, and the filter copies the matching rows of the selected tab
   * into a new tab of the same spreadsheet.
   */
  metaAds: {
    status: (spreadsheetId: string, sheetTitle: string) =>
      request<MetaAdsStatusDto>('/meta-ads/status', {
        query: { spreadsheetId, sheetTitle },
      }),
    filter: (spreadsheetId: string, sheetTitle: string, mode: MetaAdFilterMode) =>
      request<MetaAdFilterResultDto>('/meta-ads/filter', {
        method: 'POST',
        body: { spreadsheetId, sheetTitle, mode },
      }),
  },

  /** Where the PC's background jobs run (Jobs dashboard, owner only). */
  jobs: {
    list: () => request<JobsDto>('/jobs'),
    place: (job: string, runOn: JobHost) =>
      request<JobsDto>(`/jobs/${encodeURIComponent(job)}/placement`, {
        method: 'PUT',
        body: { runOn },
      }),
    /** The A20e switch, for the jobs that drive the phone. */
    phone: (job: string, on: boolean) =>
      request<JobsDto>(`/jobs/${encodeURIComponent(job)}/phone`, {
        method: 'PUT',
        body: { on },
      }),
    /** One switch for every daily quota: PC, server and A20e alike. */
    resetQuotas: () => request<JobsDto>('/jobs/quotas/reset', { method: 'POST' }),
  },
};
