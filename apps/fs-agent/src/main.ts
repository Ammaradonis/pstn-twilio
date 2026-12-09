import { SignedApiClient } from './api-client';
import { FreeswitchBridge, type Command } from './bridge';
import { ConfigError, loadConfig, type AgentConfig } from './config';
import type { NormalizedEvent } from './normalize';
import { RecordingUploader } from './recordings';

/**
 * The bridge process.
 *
 * Wiring only: it owns the two loops (event flush, command poll) and their failure
 * behaviour. Everything with a decision in it lives in a separately tested module.
 *
 * Failure policy, stated because it is the part that matters:
 *   - An API outage **never** drops an event. Events accumulate in a bounded buffer
 *     and are retried; a full buffer drops its oldest entry and says so, because
 *     unbounded growth in a long outage is how a media server runs out of memory.
 *   - A media-server outage **never** stops the command poll. Commands simply fail
 *     and are reported as failed, which is visible in the API's queue.
 */

const MAX_BUFFERED_EVENTS = 2_000;

function log(message: string): void {
  // ISO timestamp, no secrets: the four things in this process that look like secrets
  // are never interpolated into a message.
  process.stdout.write(`${new Date().toISOString()} fs-agent ${message}\n`);
}

async function main(): Promise<void> {
  let config: AgentConfig;
  try {
    config = loadConfig();
  } catch (error) {
    const message = error instanceof ConfigError ? error.message : 'invalid configuration';
    log(`${message} Refusing to start.`);
    process.exit(1);
    return;
  }

  const api = new SignedApiClient({ baseUrl: config.apiBaseUrl, secret: config.bridgeSecret });

  const buffer: NormalizedEvent[] = [];
  let droppedEvents = 0;
  let flushing = false;

  const bridge = new FreeswitchBridge({
    host: config.eslHost,
    port: config.eslPort,
    password: config.eslPassword,
    eventSpec: config.eventSpec,
    gatewayName: config.gatewayName,
    gatewayNames: config.gatewayNames,
    sipProfile: config.sipProfile,
    log,
    onEvent: (event) => {
      buffer.push(event);
      if (buffer.length > MAX_BUFFERED_EVENTS) {
        buffer.shift();
        droppedEvents += 1;
        if (droppedEvents % 100 === 1) {
          log(`Event buffer full; dropped ${droppedEvents} oldest event(s) so far.`);
        }
      }
    },
    onStatusChange: (connected) => {
      log(connected ? 'Media server reachable.' : 'Media server unreachable.');
    },
  });

  const uploader = new RecordingUploader({ api, config, log });

  // ---- event flush -------------------------------------------------------
  async function flush(): Promise<void> {
    if (flushing || buffer.length === 0) return;
    flushing = true;
    try {
      const batch = buffer.slice(0, config.batchSize);
      const result = await api.post<{ accepted: number; duplicates: number }>(
        '/api/softphone/bridge/events',
        { events: batch },
      );
      if (result.ok) {
        // Only remove what was delivered. A partial failure therefore retries the
        // whole batch, and the API's dedupe makes that safe.
        buffer.splice(0, batch.length);
      } else if (result.status === 401) {
        log('The API rejected the bridge signature. Check SOFTPHONE_BRIDGE_SECRET and the clock.');
      }
    } finally {
      flushing = false;
    }
  }

  // ---- command poll ------------------------------------------------------
  async function pollCommands(): Promise<void> {
    const fetched = await api.get<{ commands: Command[] }>('/api/softphone/bridge/commands', {
      limit: 20,
    });
    if (!fetched.ok || !fetched.data?.commands?.length) return;

    if (!config.allowCommands) {
      log(
        `Refusing to execute ${fetched.data.commands.length} command(s): SOFTPHONE_AGENT_ALLOW_COMMANDS is false.`,
      );
      return;
    }

    const results = [];
    for (const command of fetched.data.commands) {
      results.push(await bridge.execute(command));
    }
    const acked = await api.post('/api/softphone/bridge/commands/ack', { results });
    if (!acked.ok) log(`Could not acknowledge ${results.length} command(s); they will be retried.`);
  }

  // ---- status report -----------------------------------------------------
  async function reportStatus(): Promise<void> {
    const status = await bridge.status().catch(() => null);
    if (!status) return;
    await api.post('/api/softphone/bridge/events', { events: [], status });
  }

  bridge.start();

  let stopped = false;
  const shutdown = (signal: string) => {
    if (stopped) return;
    stopped = true;
    log(`${signal} received; shutting down and flushing ${buffer.length} buffered event(s).`);
    bridge.stop();
    void (async () => {
      // One last attempt to deliver what is buffered, bounded so a dead API cannot
      // hold the process open past systemd's timeout.
      const deadline = Date.now() + 5_000;
      while (buffer.length > 0 && Date.now() < deadline) {
        await flush().catch(() => undefined);
        if (buffer.length > 0) await new Promise((resolve) => setTimeout(resolve, 250));
      }
      process.exit(0);
    })();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  setInterval(() => void flush(), 1_000).unref();
  setInterval(() => void pollCommands(), config.pollIntervalMs).unref();
  setInterval(() => void reportStatus(), config.statusIntervalMs).unref();
  setInterval(() => void uploader.sweep(), 60_000).unref();

  void pollCommands();
  void reportStatus();
  log(`Bridge started (${config.agentName}); API ${config.apiBaseUrl}.`);
}

void main();
