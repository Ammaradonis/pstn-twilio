/**
 * The one HTTP helper the cost adapters use: a timeout, Basic or Bearer auth, and
 * errors that say which carrier refused and why, without ever echoing a credential.
 */

export class CarrierError extends Error {
  constructor(
    message: string,
    readonly status: number | null = null,
  ) {
    super(message);
    this.name = 'CarrierError';
  }
}

export interface FetchOptions {
  basic?: [string, string];
  bearer?: string;
  timeoutMs?: number;
}

export async function fetchJson<T = unknown>(
  carrier: string,
  url: string,
  opts: FetchOptions = {},
): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (opts.basic) {
    headers.Authorization = `Basic ${Buffer.from(`${opts.basic[0]}:${opts.basic[1]}`).toString('base64')}`;
  }
  if (opts.bearer) headers.Authorization = `Bearer ${opts.bearer}`;
  let res: Response;
  try {
    res = await fetch(url, { headers, signal: AbortSignal.timeout(opts.timeoutMs ?? 12_000) });
  } catch (err) {
    const reason = (err as Error).name === 'TimeoutError' ? 'timed out' : (err as Error).message;
    throw new CarrierError(`${carrier} did not answer (${reason}).`);
  }
  const text = await res.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (!res.ok)
    throw new CarrierError(`${carrier} refused: ${describe(res.status, body, text)}`, res.status);
  return body as T;
}

/** The carrier's own words for a refusal, from the common error shapes. */
function describe(status: number, body: unknown, text: string): string {
  const b = (body ?? {}) as Record<string, unknown>;
  const errors = b.errors as Array<Record<string, unknown>> | undefined;
  const message =
    (typeof b.message === 'string' && b.message) ||
    (typeof b.Description === 'string' && b.Description) ||
    (typeof b.detail === 'string' && b.detail) ||
    (errors?.[0] && (String(errors[0].detail ?? errors[0].title ?? '') || null)) ||
    text.slice(0, 160) ||
    'no reason given';
  // Account ids are not secrets, but they don't belong on a page either.
  return `HTTP ${status}, ${message}`.replace(/\bAC[0-9a-f]{32}\b/g, 'AC…');
}
