import { Inject, Logger } from '@nestjs/common';
import { type OnGatewayConnection, type OnGatewayInit, WebSocketGateway } from '@nestjs/websockets';
import type { Namespace, Socket } from 'socket.io';

import { SignalwireIdentityService } from './signalwire-identity.service';
import { SignalwireRealtime } from './signalwire-realtime';

/**
 * The `/signalwire` Socket.IO namespace, served only by the SignalWire API process.
 *
 * Authenticated with the same JWT contract as HTTP (`handshake.auth.token`), plus the
 * SignalWire grant. A socket only ever joins its own user's room, so an event cannot
 * reach another account. Nothing here shares a namespace or an event name with the
 * Twilio realtime gateway (which runs in a different process anyway).
 */
@WebSocketGateway({
  namespace: '/signalwire',
  cors: { origin: true, credentials: true },
  transports: ['websocket', 'polling'],
})
export class SignalwireRealtimeGateway implements OnGatewayInit, OnGatewayConnection {
  private readonly logger = new Logger(SignalwireRealtimeGateway.name);

  constructor(
    @Inject(SignalwireIdentityService) private readonly identity: SignalwireIdentityService,
    @Inject(SignalwireRealtime) private readonly realtime: SignalwireRealtime,
  ) {}

  afterInit(namespace: Namespace): void {
    this.realtime.attach(namespace);
  }

  async handleConnection(socket: Socket): Promise<void> {
    try {
      const token =
        typeof socket.handshake.auth?.token === 'string' ? socket.handshake.auth.token : null;
      const principal = await this.identity.authenticate(token);
      await this.identity.requireAccess(principal);
      await socket.join(SignalwireRealtime.room(principal.id));
      socket.emit('signalwire.ready', { provider: 'SIGNALWIRE' });
    } catch (error) {
      socket.emit('signalwire.auth.error', { message: 'Not authorized for SignalWire events.' });
      this.logger.warn(
        `Realtime connection refused: ${error instanceof Error ? error.message : 'unknown'}`,
      );
      socket.disconnect(true);
    }
  }
}
