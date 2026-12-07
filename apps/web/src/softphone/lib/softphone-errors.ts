import { ApiError } from '../../lib/api-client';

/**
 * Turns a failed softphone API request into something a person can act on.
 *
 * `message` is safe for every user. `detail` is the technical fact (status and
 * what was being done) and is only shown to owners and admins, so ordinary
 * operators never see infrastructure details.
 */
export interface SoftphoneProblem {
  kind:
    | 'network'
    | 'unauthorized'
    | 'forbidden'
    | 'not-deployed'
    | 'conflict'
    | 'refused'
    | 'rate-limited'
    | 'server'
    | 'unknown';
  status: number | null;
  message: string;
  detail: string | null;
}

export type SoftphoneAction =
  | 'load the softphone'
  | 'issue a calling credential'
  | 'authorize the call'
  | 'load recent calls'
  | 'load contacts';

/** The API's own sentence, when it sent one that is not just "Not Found". */
function serverSentence(error: ApiError): string | null {
  const payload = error.payload as { message?: unknown } | null | undefined;
  const raw = payload?.message;
  const text = typeof raw === 'string' ? raw : Array.isArray(raw) ? raw[0] : null;
  if (typeof text !== 'string' || !text.trim()) return null;
  // Nest's default 404 text ("Cannot GET /api/…") names a route, not a reason.
  if (/^Cannot (GET|POST|PUT|PATCH|DELETE) /.test(text)) return null;
  return text.trim();
}

export function describeSoftphoneError(error: unknown, action: SoftphoneAction): SoftphoneProblem {
  if (!(error instanceof ApiError)) {
    return {
      kind: 'unknown',
      status: null,
      message: `Could not ${action}.`,
      detail: error instanceof Error ? error.message : null,
    };
  }

  const said = serverSentence(error);
  const detail = `Could not ${action}: HTTP ${error.status || 'no response'} — ${error.message}`;

  switch (true) {
    case error.status === 0:
      return {
        kind: 'network',
        status: 0,
        message: `Could not reach the server to ${action}. Check the connection and try again.`,
        detail,
      };
    case error.status === 401:
      return {
        kind: 'unauthorized',
        status: 401,
        message: 'Your session has expired. Sign in again.',
        detail,
      };
    case error.status === 403:
      return {
        kind: 'forbidden',
        status: 403,
        message: said ?? 'This account is not allowed to use the softphone.',
        detail,
      };
    // A 404 with the API's own sentence ("Number not found.") comes from a route
    // that exists; only Nest's bare route-missing 404 means it is not deployed.
    case error.status === 404 && said !== null:
      return { kind: 'refused', status: 404, message: said, detail };
    case error.status === 404:
      return {
        kind: 'not-deployed',
        status: 404,
        message:
          action === 'load contacts'
            ? 'Contacts are not available for this account.'
            : 'The softphone service is not available on the server yet, so this device cannot connect.',
        detail,
      };
    case error.status === 409:
      return {
        kind: 'conflict',
        status: 409,
        message: said ?? 'Another call is already in progress on this account.',
        detail,
      };
    case error.status === 400 || error.status === 422:
      return {
        kind: 'refused',
        status: error.status,
        message: said ?? 'The server refused this request.',
        detail,
      };
    case error.status === 429:
      return {
        kind: 'rate-limited',
        status: 429,
        message: 'Too many attempts in a short time. Wait a minute, then try again.',
        detail,
      };
    case error.status >= 500:
      return {
        kind: 'server',
        status: error.status,
        message: `The server had a problem and could not ${action}. Try again shortly.`,
        detail,
      };
    default:
      return {
        kind: 'unknown',
        status: error.status,
        message: said ?? `Could not ${action}.`,
        detail,
      };
  }
}
