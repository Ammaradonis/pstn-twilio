import { Injectable, Logger } from '@nestjs/common';

import { RedisService } from '../redis/redis.service';

/**
 * Remembers bridge nonces so a captured request cannot be replayed inside the
 * signature's validity window.
 *
 * Redis is an accelerator here, exactly as it is for the Twilio webhook dedupe: if
 * Redis is down, `claim()` reports "already seen" and the request is **rejected**
 * rather than admitted. That is the deliberate choice for a control-plane
 * credential — failing closed on a duplicate is cheap, failing open is a forged CDR.
 */
@Injectable()
export class SoftphoneNonceStore {
  private readonly logger = new Logger(SoftphoneNonceStore.name);
  private static readonly TTL_SECONDS = 600;

  constructor(private readonly redis: RedisService) {}

  /** True when this nonce has never been used. False when it has, or when Redis is unavailable. */
  async claim(nonce: string): Promise<boolean> {
    const key = `softphone:event-nonce:${nonce}`;
    try {
      const reply = await this.redis.client.set(
        key,
        '1',
        'EX',
        SoftphoneNonceStore.TTL_SECONDS,
        'NX',
      );
      return reply === 'OK';
    } catch (error) {
      const message = error instanceof Error ? error.message : 'unknown';
      this.logger.error(`Nonce store unavailable, failing closed: ${message}`);
      return false;
    }
  }
}
