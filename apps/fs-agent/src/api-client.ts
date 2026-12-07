import { createHash, createHmac, randomBytes } from 'node:crypto';

/**
 * The agent's HTTP client for the API.
 *
 * Every request is signed so the API can prove it came from this agent:
 *   `X-Softphone-Signature = HMAC-SHA256(secret, "<timestamp>.<nonce>.<sha256(body)>")`
 *
 * The signature covers the body's *hash*, so the API can verify before parsing.
 */

export interface ApiClientOptions {
  baseUrl: string;
  secret: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export interface SignedRequestResult<T> {
  ok: boolean;
  status: number;
  data: T | null;
  error?: string;
}

export class SignedApiClient {
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  constructor(private readonly options: ApiClientOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
  }

  async get<T>(
    path: string,
    query?: Record<string, string | number | undefined>,
  ): Promise<SignedRequestResult<T>> {
    return this.request<T>('GET', path, undefined, query);
  }

  async post<T>(path: string, body: unknown): Promise<SignedRequestResult<T>> {
    return this.request<T>('POST', path, body);
  }

  private async request<T>(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    query?: Record<string, string | number | undefined>,
  ): Promise<SignedRequestResult<T>> {
    const payload = body === undefined ? '' : JSON.stringify(body);
    const timestamp = Math.floor(this.now() / 1000);
    const nonce = randomBytes(16).toString('hex');
    const bodySha256 = createHash('sha256').update(payload).digest('hex');
    const signature = createHmac('sha256', this.options.secret)
      .update(`${timestamp}.${nonce}.${bodySha256}`)
      .digest('hex');

    const url = new URL(`${this.options.baseUrl}${path}`);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value === undefined) continue;
      url.searchParams.set(key, String(value));
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.options.timeoutMs ?? 20_000);

    try {
      const response = await this.fetchImpl(url.toString(), {
        method,
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          'X-Softphone-Timestamp': String(timestamp),
          'X-Softphone-Nonce': nonce,
          'X-Softphone-Body-Sha256': bodySha256,
          'X-Softphone-Signature': signature,
        },
        ...(method === 'POST' ? { body: payload } : {}),
      });

      const text = await response.text();
      let data: T | null = null;
      if (text) {
        try {
          data = JSON.parse(text) as T;
        } catch {
          data = null;
        }
      }
      return {
        ok: response.ok,
        status: response.status,
        data,
        error: response.ok ? undefined : `HTTP ${response.status}`,
      };
    } catch (error) {
      return {
        ok: false,
        status: 0,
        data: null,
        error: error instanceof Error ? error.message : 'network error',
      };
    } finally {
      clearTimeout(timeout);
    }
  }
}
