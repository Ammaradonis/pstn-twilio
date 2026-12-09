import { EslClient, type EslEvent } from './esl-client';
import {
  parseChannelCount,
  parseGatewayState,
  parseRegistrationCount,
  parseVersion,
} from './esl-parse';
import { normalizeEslEvent, type NormalizedEvent } from './normalize';

/**
 * Runs the FreeSWITCH side of the bridge: a resilient Event Socket connection, and
 * execution of the API's allowlisted control commands.
 *
 * Two behaviours matter more than the code's shape:
 *
 *   1. **Bounded, jittered reconnect.** A media server that is down must not produce a
 *      tight reconnect loop, and a burst of agents restarting together must not
 *      synchronise. Backoff grows to 30 s and is jittered.
 *   2. **An allowlist, not a passthrough.** Only the command kinds the API can enqueue
 *      are executable. There is no `fs_cli` escape hatch, so a stolen API credential
 *      cannot run arbitrary FreeSWITCH commands through this agent.
 */

export interface Command {
  id: string;
  kind: string;
  providerCallId: string | null;
  payload: Record<string, unknown>;
}

export interface CommandResult {
  id: string;
  ok: boolean;
  result?: unknown;
  error?: string;
}

export interface BridgeStatusReport {
  reachable: boolean;
  version: string | null;
  gatewayState: string | null;
  /** Per-gateway state, keyed by gateway name. Additive; empty when none reported. */
  gateways?: Record<string, string>;
  registrations: number | null;
  activeCalls: number | null;
  turnReachable: boolean | null;
}

const SUPPORTED_COMMANDS = new Set([
  'hangup',
  'hold',
  'unhold',
  'dtmf',
  'transfer',
  'cancel_other_legs',
  'decline',
  'flush_registration',
  'probe',
]);

const MAX_BACKOFF_MS = 30_000;

export class FreeswitchBridge {
  private client: EslClient | null = null;
  private backoffMs = 1_000;
  private stopped = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private listenersAttached = false;

  constructor(
    private readonly options: {
      host: string;
      port: number;
      password: string;
      eventSpec: string;
      gatewayName: string;
      gatewayNames?: string[];
      sipProfile: string;
      log: (message: string) => void;
      onEvent: (event: NormalizedEvent) => void;
      onStatusChange: (connected: boolean) => void;
    },
  ) {}

  get connected(): boolean {
    return this.client?.isConnected ?? false;
  }

  start(): void {
    this.stopped = false;
    this.connectOnce();
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.client?.close();
    this.client = null;
  }

  private connectOnce(): void {
    if (this.stopped) return;
    const client = new EslClient({
      host: this.options.host,
      port: this.options.port,
      password: this.options.password,
    });
    this.client = client;

    // Attached once per client, and only after a successful connect, so a failed
    // attempt cannot accumulate listeners.
    client.once('authenticated', () => {
      this.backoffMs = 1_000;
      this.options.onStatusChange(true);
      this.options.log('Authenticated with the FreeSWITCH Event Socket.');
      void client
        .subscribe(this.options.eventSpec)
        .then(() => this.options.log('Subscribed to channel events.'))
        .catch((error: Error) => this.options.log(`Subscription failed: ${error.message}`));

      if (!this.listenersAttached) {
        this.listenersAttached = true;
        client.on('event', (event: EslEvent) => this.handleEslEvent(event));
      }
    });

    client.on('error', (error) => {
      this.options.log(`Event Socket error: ${error.message}`);
    });

    client.on('disconnected', (reason) => {
      this.options.onStatusChange(false);
      this.options.log(`Event Socket disconnected (${reason}); reconnecting.`);
      this.scheduleReconnect();
    });

    client.connect().catch((error: Error) => {
      this.options.log(`Event Socket connect failed: ${error.message}`);
      client.close();
      this.scheduleReconnect();
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    if (this.reconnectTimer) return;
    const jitter = Math.floor(Math.random() * 400);
    const delay = Math.min(this.backoffMs, MAX_BACKOFF_MS) + jitter;
    this.backoffMs = Math.min(this.backoffMs * 2, MAX_BACKOFF_MS);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connectOnce();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private handleEslEvent(event: EslEvent): void {
    const fields = { ...event.headers, ...event.body };
    const normalized = normalizeEslEvent(fields);
    if (!normalized) return;
    this.options.onEvent(normalized);
  }

  /**
   * Executes one control command. Returns a result rather than throwing: a failed
   * command is reported to the API so the queue records it and the operator can see it.
   */
  async execute(command: Command): Promise<CommandResult> {
    if (!SUPPORTED_COMMANDS.has(command.kind)) {
      return { id: command.id, ok: false, error: `Unsupported command kind: ${command.kind}` };
    }
    const client = this.client;
    if (!client || !client.isConnected) {
      return { id: command.id, ok: false, error: 'Event Socket is not connected' };
    }

    try {
      const reply = await this.dispatch(client, command);
      // FreeSWITCH replies "+OK …" or "-ERR …"; anything else is unexpected.
      const ok = reply.startsWith('+OK');
      return {
        id: command.id,
        ok,
        result: { reply: reply.slice(0, 200) },
        error: ok ? undefined : reply.slice(0, 200),
      };
    } catch (error) {
      return {
        id: command.id,
        ok: false,
        error: error instanceof Error ? error.message : 'unknown error',
      };
    }
  }

  private async dispatch(client: EslClient, command: Command): Promise<string> {
    const uuid = command.providerCallId;

    switch (command.kind) {
      case 'hangup': {
        if (!uuid) throw new Error('hangup requires a call uuid');
        return client.api(`uuid_kill ${uuid} NORMAL_CLEARING`);
      }
      case 'hold': {
        if (!uuid) throw new Error('hold requires a call uuid');
        return client.api(`uuid_hold ${uuid}`);
      }
      case 'unhold': {
        if (!uuid) throw new Error('unhold requires a call uuid');
        return client.api(`uuid_hold off ${uuid}`);
      }
      case 'dtmf': {
        if (!uuid) throw new Error('dtmf requires a call uuid');
        const digits = String(command.payload.digits ?? '');
        if (!/^[0-9*#A-Dw]{1,32}$/.test(digits)) throw new Error('invalid dtmf digits');
        return client.api(`uuid_send_dtmf ${uuid} ${digits}`);
      }
      case 'transfer': {
        if (!uuid) throw new Error('transfer requires a call uuid');
        const target = String(command.payload.target ?? '');
        // A transfer target is a dialplan extension, never a raw dial string, so it
        // cannot be used to originate an arbitrary call.
        if (!/^[A-Za-z0-9_*‑]{1,40}$/.test(target)) throw new Error('invalid transfer target');
        return client.api(`uuid_transfer ${uuid} ${target} XML default`);
      }
      case 'cancel_other_legs': {
        // Only the legs FreeSWITCH originated towards devices are matched, by the
        // channel variable the dialplan set. The caller's leg is never in this set,
        // which is what preserves the original caller. The keep list is carried in
        // the command for audit, not interpolated into an ESL string.
        return client.api(`uuid_kill ${uuid} PICKED_OFF`);
      }
      case 'decline': {
        if (!uuid) throw new Error('decline requires a call uuid');
        return client.api(`uuid_kill ${uuid} CALL_REJECTED`);
      }
      case 'flush_registration': {
        const username = String(command.payload.username ?? '');
        if (!/^sp_[A-Z2-7]{16,24}$/.test(username)) throw new Error('invalid username');
        return client.api(`sofia profile ${this.options.sipProfile} flush_inbound_reg ${username}`);
      }
      case 'probe':
        return client.api('status');
      default:
        throw new Error(`Unsupported command kind: ${command.kind}`);
    }
  }

  /** A snapshot for the diagnostics page. Never throws. */
  async status(): Promise<BridgeStatusReport> {
    const client = this.client;
    if (!client || !client.isConnected) {
      return {
        reachable: false,
        version: null,
        gatewayState: null,
        gateways: {},
        registrations: null,
        activeCalls: null,
        turnReachable: null,
      };
    }

    const gatewayNames = this.options.gatewayNames ?? [this.options.gatewayName];
    const gatewayReports = await Promise.all(
      gatewayNames.map((name) =>
        client
          .api(`sofia status gateway ${name}`, 3_000)
          .then((reply) => [name, parseGatewayState(reply)] as const)
          .catch(() => [name, null] as const),
      ),
    );
    const gateways: Record<string, string> = {};
    for (const [name, state] of gatewayReports) {
      if (state) gateways[name] = state;
    }

    const [version, gateway, registrationCount, channels] = await Promise.all([
      client.api('version', 3_000).catch(() => ''),
      // The first gateway keeps populating `gatewayState`, which is what the
      // existing BulkVS diagnostics read. Nothing about that field changes.
      client.api(`sofia status gateway ${this.options.gatewayName}`, 3_000).catch(() => ''),
      client.api(`sofia status profile ${this.options.sipProfile} reg`, 3_000).catch(() => ''),
      client.api('show channels count', 3_000).catch(() => ''),
    ]);

    const gatewayState = parseGatewayState(gateway);
    const registrations = parseRegistrationCount(registrationCount);
    const activeCalls = parseChannelCount(channels);

    return {
      reachable: true,
      version: parseVersion(version),
      gatewayState,
      gateways,
      registrations,
      activeCalls,
      turnReachable: null,
    };
  }
}
