import type {
  SignalwireAccountReadinessDto,
  SignalwireBlockedNumberDto,
  SignalwireBootstrapDto,
  SignalwireCallDto,
  SignalwireCallerIdDto,
  SignalwireCallIntentDto,
  SignalwireCallPageDto,
  SignalwireContactDto,
  SignalwireCredentialDto,
  SignalwireDeviceCallEvent,
  SignalwireDeviceConfigDto,
  SignalwireDeviceDto,
  SignalwireDiagnosticsDto,
  SignalwireDialCheckDto,
  SignalwireMediaSummary,
  SignalwireRecordingDto,
  SignalwireSettingsDto,
  SignalwireSuppressionDto,
} from '@pstn-twilio/shared';

import { useAuthStore } from '../../lib/auth-store';

/**
 * The SignalWire portal's own HTTP client.
 *
 * It talks ONLY to the SignalWire API (a separate deployment), never to the Twilio API,
 * and it deliberately does not reuse `lib/api-client`: that client logs the whole console
 * out on any 401, and a SignalWire refusal must never end a Twilio session. Errors here
 * are reported to the SignalWire page that made the request and nowhere else.
 */

const DEFAULT_BASE = 'https://signalwire-api.bestsoftphone.site/api';

export const SIGNALWIRE_API_BASE: string =
  (import.meta.env.VITE_SIGNALWIRE_API_BASE_URL as string | undefined)
    ?.trim()
    .replace(/\/+$/, '') || DEFAULT_BASE;

export type SignalwireApiErrorKind = 'network' | 'auth' | 'forbidden' | 'http';

export class SignalwireApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly kind: SignalwireApiErrorKind,
    readonly reason?: string,
  ) {
    super(message);
    this.name = 'SignalwireApiError';
  }
}

let cspBlocked = false;
if (typeof document !== 'undefined') {
  // The site's Content-Security-Policy lists every host the browser may call. Until the
  // SignalWire API host is added there, the browser blocks the request before it leaves;
  // say exactly that instead of a generic "network error".
  document.addEventListener('securitypolicyviolation', (event) => {
    if (
      event.blockedURI &&
      event.blockedURI.includes(new URL(SIGNALWIRE_API_BASE, window.location.href).host)
    ) {
      cspBlocked = true;
    }
  });
}

export function signalwireApiBlockedByCsp(): boolean {
  return cspBlocked;
}

function token(): string | null {
  return useAuthStore.getState().token;
}

async function request<T>(path: string, init: RequestInit & { auth?: boolean } = {}): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  if (init.auth !== false) {
    const current = token();
    if (!current) throw new SignalwireApiError('Sign in to the console first.', 401, 'auth');
    headers.Authorization = `Bearer ${current}`;
  }
  let response: Response;
  try {
    response = await fetch(`${SIGNALWIRE_API_BASE}${path}`, {
      ...init,
      headers,
      signal: init.signal ?? AbortSignal.timeout(15_000),
    });
  } catch {
    throw new SignalwireApiError(
      cspBlocked
        ? 'The browser blocked the SignalWire API: its host is not yet in the site’s Content-Security-Policy (connect-src).'
        : 'The SignalWire API could not be reached. It may not be deployed yet.',
      0,
      'network',
    );
  }
  if (!response.ok) {
    let message = `SignalWire API answered HTTP ${response.status}.`;
    let reason: string | undefined;
    try {
      const body = (await response.json()) as {
        message?: string | string[] | { message?: string; reason?: string };
        reason?: string;
      };
      const raw = body.message;
      if (typeof raw === 'string') message = raw;
      else if (Array.isArray(raw)) message = raw.join(' ');
      else if (raw && typeof raw === 'object' && raw.message) {
        message = raw.message;
        reason = raw.reason;
      }
      reason = reason ?? body.reason;
    } catch {
      // Not JSON: keep the status line.
    }
    const kind: SignalwireApiErrorKind =
      response.status === 401 ? 'auth' : response.status === 403 ? 'forbidden' : 'http';
    throw new SignalwireApiError(message, response.status, kind, reason);
  }
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

const json = (body: unknown) => JSON.stringify(body);

export interface SignalwireCallReportInput {
  intentId: string;
  deviceId: string;
  event: SignalwireDeviceCallEvent;
  sipCode?: number;
  reason?: string;
  seq?: number;
  media?: SignalwireMediaSummary;
}

export interface SignalwireHealthDto {
  status: 'ok';
  provider: 'SIGNALWIRE';
  enabled: boolean;
  database: 'ok' | 'error';
}

export type SignalwireAdminCallerIdDto = SignalwireCallerIdDto & {
  userId: string | null;
  verifiedAt: string | null;
};

export const swApi = {
  health: () => request<SignalwireHealthDto>('/signalwire/health', { auth: false }),
  bootstrap: () => request<SignalwireBootstrapDto>('/signalwire/bootstrap'),

  deviceConfig: () => request<SignalwireDeviceConfigDto>('/signalwire/device/config'),
  devices: () => request<SignalwireDeviceDto[]>('/signalwire/devices'),
  enrollDevice: (input: { id: string; name?: string; platform?: string; userAgent?: string }) =>
    request<SignalwireDeviceDto>('/signalwire/devices', { method: 'POST', body: json(input) }),
  revokeDevice: (id: string) =>
    request<{ revoked: true }>(`/signalwire/devices/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  credentials: (deviceId: string) =>
    request<SignalwireCredentialDto>('/signalwire/device/credentials', {
      method: 'POST',
      body: json({ deviceId }),
    }),
  reportDevice: (input: { deviceId: string; linkState?: string; detail?: string }) =>
    request<{ ok: true }>('/signalwire/device/report', { method: 'POST', body: json(input) }),

  dialCheck: (destination: string) =>
    request<SignalwireDialCheckDto>('/signalwire/dial-check', {
      method: 'POST',
      body: json({ destination }),
    }),
  prepare: (input: {
    deviceId: string;
    kind?: 'pstn' | 'echo';
    destination?: string;
    callerIdId?: string;
  }) =>
    request<SignalwireCallIntentDto>('/signalwire/calls/prepare', {
      method: 'POST',
      body: json(input),
    }),
  report: (input: SignalwireCallReportInput) =>
    request<{ recorded: boolean; applied: boolean; callId: string | null }>(
      '/signalwire/calls/report',
      {
        method: 'POST',
        body: json(input),
      },
    ),
  calls: (query: { cursor?: string | null; q?: string; limit?: number } = {}) => {
    const params = new URLSearchParams();
    if (query.cursor) params.set('cursor', query.cursor);
    if (query.q) params.set('q', query.q);
    if (query.limit) params.set('limit', String(query.limit));
    const suffix = params.toString();
    return request<SignalwireCallPageDto>(`/signalwire/calls${suffix ? `?${suffix}` : ''}`);
  },
  call: (id: string) => request<SignalwireCallDto>(`/signalwire/calls/${encodeURIComponent(id)}`),
  callByIntent: (intentId: string) =>
    request<{ call: SignalwireCallDto | null }>(
      `/signalwire/calls/by-intent/${encodeURIComponent(intentId)}`,
    ),
  hangup: (id: string) =>
    request<{ queued: true }>(`/signalwire/calls/${encodeURIComponent(id)}/hangup`, {
      method: 'POST',
    }),

  recordings: () => request<SignalwireRecordingDto[]>('/signalwire/recordings'),
  settings: () => request<SignalwireSettingsDto>('/signalwire/settings'),
  updateSettings: (
    input: Partial<
      Pick<SignalwireSettingsDto, 'doNotDisturb' | 'ringSeconds' | 'defaultCallerIdId'>
    >,
  ) =>
    request<SignalwireSettingsDto>('/signalwire/settings', { method: 'PATCH', body: json(input) }),
  blocked: () => request<SignalwireBlockedNumberDto[]>('/signalwire/blocked'),
  block: (number: string) =>
    request<SignalwireBlockedNumberDto>('/signalwire/blocked', {
      method: 'POST',
      body: json({ number }),
    }),
  unblock: (number: string) =>
    request<{ deleted: boolean }>('/signalwire/blocked/remove', {
      method: 'POST',
      body: json({ number }),
    }),
  contacts: (q?: string) =>
    request<SignalwireContactDto[]>(
      `/signalwire/contacts${q ? `?q=${encodeURIComponent(q)}` : ''}`,
    ),
  createContact: (input: { name: string; number: string; notes?: string }) =>
    request<SignalwireContactDto>('/signalwire/contacts', { method: 'POST', body: json(input) }),
  updateContact: (id: string, input: { name: string; number: string; notes?: string }) =>
    request<SignalwireContactDto>(`/signalwire/contacts/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: json(input),
    }),
  deleteContact: (id: string) =>
    request<{ deleted: true }>(`/signalwire/contacts/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  diagnostics: () => request<SignalwireDiagnosticsDto>('/signalwire/diagnostics'),

  admin: {
    accountReadiness: (refresh = false) =>
      request<SignalwireAccountReadinessDto>(
        `/signalwire/admin/account-readiness${refresh ? '?refresh=1' : ''}`,
      ),
    callerIds: () => request<SignalwireAdminCallerIdDto[]>('/signalwire/admin/caller-ids'),
    createCallerId: (input: {
      e164: string;
      label?: string;
      userId?: string;
      gatewayName?: string;
    }) =>
      request<SignalwireCallerIdDto>('/signalwire/admin/caller-ids', {
        method: 'POST',
        body: json(input),
      }),
    updateCallerId: (
      id: string,
      input: { label?: string; active?: boolean; gatewayName?: string },
    ) =>
      request<SignalwireCallerIdDto>(`/signalwire/admin/caller-ids/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: json(input),
      }),
    reverifyCallerId: (id: string) =>
      request<SignalwireCallerIdDto>(
        `/signalwire/admin/caller-ids/${encodeURIComponent(id)}/verify`,
        { method: 'POST' },
      ),
    suppressions: () => request<SignalwireSuppressionDto[]>('/signalwire/admin/suppressions'),
    suppress: (number: string, reason: string) =>
      request<SignalwireSuppressionDto>('/signalwire/admin/suppressions', {
        method: 'POST',
        body: json({ number, reason }),
      }),
    unsuppress: (number: string) =>
      request<{ deleted: boolean }>('/signalwire/admin/suppressions/remove', {
        method: 'POST',
        body: json({ number }),
      }),
    access: () =>
      request<
        {
          userId: string;
          email: string | null;
          enabled: boolean;
          note: string | null;
          updatedAt: string;
        }[]
      >('/signalwire/admin/access'),
    setAccess: (userId: string, enabled: boolean, note?: string) =>
      request<{ userId: string; enabled: boolean }>(
        `/signalwire/admin/access/${encodeURIComponent(userId)}`,
        {
          method: 'PUT',
          body: json({ enabled, note }),
        },
      ),
  },
};

/** One line a person can act on, for any error this client throws. */
export function signalwireErrorText(error: unknown): string {
  if (error instanceof SignalwireApiError) {
    if (error.kind === 'auth')
      return 'Your session is not valid for the SignalWire API. Sign in to the console again.';
    if (error.kind === 'forbidden' && /grant|access/i.test(error.message)) {
      return 'SignalWire access has not been granted to this account. Ask the owner to enable it.';
    }
    return error.message;
  }
  return error instanceof Error ? error.message : 'Something went wrong.';
}
