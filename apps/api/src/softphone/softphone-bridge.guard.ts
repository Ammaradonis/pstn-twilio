import {
  CanActivate,
  ExecutionContext,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request } from 'express';

import { verifyBridgeRequest } from './softphone-credentials';
import { SoftphoneNonceStore } from './softphone-nonce.store';
import { SoftphoneConfig } from './softphone.config';

export const BRIDGE_HEADERS = {
  timestamp: 'x-softphone-timestamp',
  nonce: 'x-softphone-nonce',
  signature: 'x-softphone-signature',
  bodySha256: 'x-softphone-body-sha256',
} as const;

/**
 * Authenticates the FreeSWITCH bridge.
 *
 * The bridge is the only component allowed to assert that a call happened or to
 * change a call's state, so its requests are signed with a shared secret and a
 * per-request nonce. Three independent things must hold:
 *
 *   1. The HMAC over `timestamp.nonce.bodySha256` is valid (constant-time compare).
 *   2. The timestamp is inside a 5-minute window, so a capture cannot be replayed
 *      later.
 *   3. The nonce has never been seen, so a capture cannot be replayed *now*.
 *
 * Failures are logged with the reason only. The secret, the signature and the body
 * never appear in a log line.
 */
@Injectable()
export class SoftphoneBridgeGuard implements CanActivate {
  private readonly logger = new Logger(SoftphoneBridgeGuard.name);

  constructor(
    private readonly config: SoftphoneConfig,
    private readonly nonces: SoftphoneNonceStore,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<Request & { rawBody?: Buffer }>();

    const headers = {
      timestamp: headerValue(request, BRIDGE_HEADERS.timestamp),
      nonce: headerValue(request, BRIDGE_HEADERS.nonce),
      signature: headerValue(request, BRIDGE_HEADERS.signature),
      bodySha256: headerValue(request, BRIDGE_HEADERS.bodySha256),
    };

    const rawBody = request.rawBody ?? Buffer.from('', 'utf8');

    const result = verifyBridgeRequest({
      secret: this.config.env.bridgeSecret,
      headers,
      rawBody,
    });

    if (!result.ok) {
      this.logger.warn(`Rejected FreeSWITCH bridge request: ${result.reason}`);
      throw new UnauthorizedException('Bridge request rejected.');
    }

    // Only consume the nonce once the signature is known good, so a forged request
    // cannot burn a real nonce and deny a legitimate one.
    const firstUse = await this.nonces.claim(headers.nonce!);
    if (!firstUse) {
      this.logger.warn('Rejected FreeSWITCH bridge request: replayed nonce');
      throw new UnauthorizedException('Bridge request rejected.');
    }

    return true;
  }
}

function headerValue(request: Request, name: string): string | undefined {
  const raw = request.headers[name];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}
