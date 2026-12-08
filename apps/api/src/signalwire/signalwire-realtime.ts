import { Injectable, Logger } from '@nestjs/common';
import type { SignalwireEventName } from '@pstn-twilio/shared';
import type { Namespace } from 'socket.io';

/**
 * Emits `signalwire.*` events to one user's sockets on the `/signalwire` namespace.
 *
 * Events are hints, not the source of truth: a client that misses one reconciles over
 * REST. Emitting is therefore best-effort and never throws into a call path. Until the
 * gateway attaches its namespace (and in unit tests) every emit is a no-op.
 */
@Injectable()
export class SignalwireRealtime {
  private readonly logger = new Logger(SignalwireRealtime.name);
  private namespace: Namespace | null = null;

  attach(namespace: Namespace): void {
    this.namespace = namespace;
  }

  static room(userId: string): string {
    return `sw:user:${userId}`;
  }

  toUser(
    userId: string | null | undefined,
    event: SignalwireEventName,
    payload: Record<string, unknown>,
  ): void {
    if (!userId || !this.namespace) return;
    try {
      this.namespace
        .to(SignalwireRealtime.room(userId))
        .emit(event, { ...payload, provider: 'SIGNALWIRE' });
    } catch (error) {
      this.logger.warn(
        `Realtime emit failed: ${error instanceof Error ? error.message : 'unknown'}`,
      );
    }
  }
}
