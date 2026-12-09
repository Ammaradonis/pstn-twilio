/**
 * A minimal FreeSWITCH Event Socket Library (ESL) client.
 *
 * Written rather than depended on, for three reasons:
 *
 *   1. The agent must run on the media-server host with **no install step**, so an
 *      npm resolution failure cannot stop call events being reported.
 *   2. Reconnect semantics are the whole point of this process, so they need to be
 *      explicit and testable rather than inherited from a third party.
 *   3. The surface needed is small: connect, `auth`, `api` commands, and a stream of
 *      `text/event-plain` frames.
 *
 * Protocol facts, checked because the requirements document gets them wrong:
 *   - Authentication is the plain command `auth <password>`; there is **no**
 *     `<X-PRE-POOL-PASSWORD>` header in this protocol.
 *   - The greeting is a `Content-Type: auth/request` block with no body.
 *   - Events arrive as `Content-Type: text/event-plain` with a `Content-Length`
 *     body of newline-separated url-encoded fields.
 */

import { EventEmitter } from 'node:events';
import { Socket } from 'node:net';

export interface EslOptions {
  host: string;
  port: number;
  password: string;
  connectTimeoutMs?: number;
  commandTimeoutMs?: number;
}

export interface EslEvent {
  headers: Record<string, string>;
  body: Record<string, string>;
}

export interface EslClientEvents {
  connected: [];
  authenticated: [];
  disconnected: [reason: string];
  error: [error: Error];
  event: [event: EslEvent];
}

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 5_000;

interface PendingReply {
  resolve: (text: string) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  command: string;
}

export class EslClient extends EventEmitter<EslClientEvents> {
  private socket: Socket | null = null;
  private buffer = Buffer.alloc(0);
  private pendingHeaders: Record<string, string> | null = null;
  private pendingBodyLength = 0;
  private readonly pending: PendingReply[] = [];
  private closedByUs = false;

  constructor(private readonly options: EslOptions) {
    super();
  }

  get isConnected(): boolean {
    return this.socket !== null && !this.socket.destroyed;
  }

  async connect(): Promise<void> {
    if (this.socket) return;
    this.closedByUs = false;

    await new Promise<void>((resolve, reject) => {
      const socket = new Socket();
      const timeout = setTimeout(() => {
        socket.destroy();
        reject(new Error('ESL connection timed out'));
      }, this.options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS);

      socket.once('error', (error) => {
        clearTimeout(timeout);
        reject(error);
      });

      socket.connect(this.options.port, this.options.host, () => {
        clearTimeout(timeout);
        socket.removeAllListeners('error');
        socket.on('error', (error) => this.emit('error', error));
        socket.on('data', (chunk: Buffer) => this.onData(chunk));
        socket.on('close', () => {
          this.socket = null;
          this.rejectAll(new Error('ESL connection closed'));
          if (!this.closedByUs) this.emit('disconnected', 'socket closed');
        });
        this.socket = socket;
        this.buffer = Buffer.alloc(0);
        this.pendingHeaders = null;
        this.pendingBodyLength = 0;
        this.emit('connected');
        resolve();
      });
    });

    // The greeting is a header block with `Content-Type: auth/request`; it is
    // consumed by the parser and deliberately produces no pending reply.
    const reply = await this.command(`auth ${this.options.password}`);
    if (!/^\+OK/i.test(reply)) {
      this.close();
      throw new Error('ESL authentication rejected');
    }
    this.emit('authenticated');
  }

  /** Runs an `api` command and resolves with its reply text. */
  api(
    command: string,
    timeoutMs = this.options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
  ): Promise<string> {
    return this.command(`api ${command}`, timeoutMs);
  }

  /** Sends a bare command (e.g. `auth …`, `event plain …`) and awaits its reply. */
  command(
    line: string,
    timeoutMs = this.options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
  ): Promise<string> {
    if (!this.socket || this.socket.destroyed) {
      return Promise.reject(new Error('ESL is not connected'));
    }
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.pending.findIndex((entry) => entry.timer === timer);
        if (index !== -1) this.pending.splice(index, 1);
        reject(new Error(`ESL command timed out: ${line.split(' ')[0]}`));
      }, timeoutMs);

      this.pending.push({ resolve, reject, timer, command: line });
      this.socket!.write(`${line}\n\n`);
    });
  }

  async subscribe(eventSpec: string): Promise<void> {
    const reply = await this.command(`event plain ${eventSpec}`);
    if (!/^\+OK/i.test(reply)) throw new Error('ESL event subscription rejected');
  }

  close(): void {
    this.closedByUs = true;
    this.rejectAll(new Error('ESL client closed'));
    if (this.socket) {
      this.socket.removeAllListeners();
      this.socket.destroy();
      this.socket = null;
    }
  }

  // -------------------------------------------------------------------------

  private rejectAll(error: Error): void {
    for (const entry of this.pending.splice(0)) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
  }

  private onData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);

    for (;;) {
      if (this.pendingHeaders === null) {
        const separator = this.buffer.indexOf('\n\n');
        if (separator === -1) return;
        this.pendingHeaders = parseHeaders(this.buffer.subarray(0, separator).toString('utf8'));
        this.buffer = this.buffer.subarray(separator + 2);
        const length = Number(this.pendingHeaders['content-length'] ?? 0);
        this.pendingBodyLength = Number.isFinite(length) && length > 0 ? length : 0;
      }

      if (this.pendingBodyLength > 0) {
        if (this.buffer.length < this.pendingBodyLength) return;
        const body = this.buffer.subarray(0, this.pendingBodyLength).toString('utf8');
        this.buffer = this.buffer.subarray(this.pendingBodyLength);
        const headers = this.pendingHeaders;
        this.pendingHeaders = null;
        this.pendingBodyLength = 0;
        this.dispatch(headers, body);
      } else {
        const headers = this.pendingHeaders;
        this.pendingHeaders = null;
        this.dispatch(headers, '');
      }
    }
  }

  private dispatch(headers: Record<string, string>, body: string): void {
    const contentType = headers['content-type'] ?? '';

    if (contentType.includes('text/event-plain')) {
      this.emit('event', { headers, body: parseUrlEncoded(body) });
      return;
    }
    if (contentType.includes('auth/request')) {
      // Greeting. Nothing is waiting on it.
      return;
    }

    const next = this.pending.shift();
    if (!next) return;
    clearTimeout(next.timer);
    next.resolve(replyTextFor(contentType, headers, body));
  }
}

/**
 * The text of a command reply.
 *
 * This was the defect that made every `api` command resolve to an empty string:
 * FreeSWITCH answers an `api …` command with `Content-Type: api/response` and puts
 * the result in the **body**, leaving `Reply-Text` off the frame entirely. Reading
 * only `reply-text` therefore reported `version`, `sofia status`, `show channels
 * count` and every `uuid_kill` as empty — the status panel showed blanks and every
 * call-control command was reported as failed even when it succeeded.
 *
 * `api/response` bodies win; the `command/reply` style (`+OK …` in `Reply-Text`)
 * is used when there is no body. The body is trimmed because FreeSWITCH terminates
 * it with a newline.
 */
export function replyTextFor(
  contentType: string,
  headers: Record<string, string>,
  body: string,
): string {
  const reply = headers['reply-text'] ?? '';
  if (contentType.includes('api/response') && body.trim() !== '') return body.trim();
  return reply.trim() !== '' ? reply : body.trim();
}

export function parseHeaders(block: string): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const line of block.split('\n')) {
    const index = line.indexOf(':');
    if (index === -1) continue;
    headers[line.slice(0, index).trim().toLowerCase()] = line.slice(index + 1).trim();
  }
  return headers;
}

/**
 * Parses the url-encoded `text/event-plain` body. FreeSWITCH uses `=` between key
 * and value and a newline between fields.
 */
export function parseUrlEncoded(body: string): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const pair of body.split('\n')) {
    if (!pair) continue;
    const index = pair.indexOf('=');
    if (index === -1) continue;
    const key = safeDecode(pair.slice(0, index));
    fields[key] = safeDecode(pair.slice(index + 1));
  }
  return fields;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
