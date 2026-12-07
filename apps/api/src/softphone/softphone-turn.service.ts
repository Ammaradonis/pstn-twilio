import { createHmac } from 'crypto';

import { Injectable } from '@nestjs/common';

import { SoftphoneConfig } from './softphone.config';

/**
 * Short-lived TURN credentials, using the coturn `use-auth-secret` scheme
 * (the "TURN REST API" convention described in draft-uberti-behave-turn-rest-00).
 *
 * Why not fixed credentials: a TURN server is a bandwidth relay, so a leaked static
 * credential is an open relay for anyone who reads it out of the page. With a shared
 * secret, the server never holds per-user credentials at all — it recomputes
 * `HMAC-SHA1(secret, "<expiry>:<id>")` on each allocation, and the credential dies
 * at its embedded expiry with no revocation step.
 *
 * The username format is load-bearing: coturn parses the timestamp before the first
 * colon. Getting it wrong produces a 401 from the TURN server and a browser that
 * silently falls back to host candidates — the classic "it works on my LAN" bug.
 */

export interface TurnCredential {
  username: string;
  credential: string;
  ttlSeconds: number;
  expiresAt: number;
}

/**
 * Pure implementation, so the format can be tested against a fixed vector.
 *
 * @param secret   the coturn `static-auth-secret`
 * @param id       opaque identity embedded in the username, e.g. a device id
 * @param ttlSec   lifetime in seconds from `nowMs`
 * @param nowMs    injectable clock for tests
 */
export function buildTurnCredential(
  secret: string,
  id: string,
  ttlSec: number,
  nowMs: number = Date.now(),
): TurnCredential {
  const expiresAt = Math.floor(nowMs / 1000) + Math.max(1, Math.floor(ttlSec));
  // coturn splits on ':' — the id must not contain one.
  const safeId = id.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64) || 'anon';
  const username = `${expiresAt}:${safeId}`;
  const credential = createHmac('sha1', secret).update(username).digest('base64');
  return { username, credential, ttlSeconds: Math.max(1, Math.floor(ttlSec)), expiresAt };
}

@Injectable()
export class SoftphoneTurnService {
  constructor(private readonly config: SoftphoneConfig) {}

  get configured(): boolean {
    return this.config.env.turnSharedSecret !== null && this.config.env.iceUrls.length > 0;
  }

  /** The URLs the browser is given. STUN entries are passed through untouched. */
  get iceUrls(): string[] {
    return this.config.env.iceUrls;
  }

  /**
   * ICE servers for one device, or an empty list when TURN is not configured.
   *
   * An unconfigured TURN is reported, not thrown: a softphone that still works
   * over STUN on an open network is better than one that refuses to start, and the
   * diagnostics page tells the operator TURN is missing.
   */
  iceServersFor(deviceId: string): Array<{
    urls: string | string[];
    username?: string;
    credential?: string;
  }> {
    const urls = this.config.env.iceUrls;
    if (urls.length === 0) return [];

    const stun = urls.filter((url) => url.startsWith('stun:'));
    const turn = urls.filter((url) => url.startsWith('turn:') || url.startsWith('turns:'));
    const servers: Array<{ urls: string | string[]; username?: string; credential?: string }> = [];

    if (stun.length) servers.push({ urls: stun });

    const secret = this.config.env.turnSharedSecret;
    if (turn.length && secret) {
      const cred = buildTurnCredential(secret, deviceId, this.config.env.turnTtlSeconds);
      servers.push({ urls: turn, username: cred.username, credential: cred.credential });
    }
    return servers;
  }

  /** Presence and shape of the TURN configuration, for diagnostics. No values. */
  describe(): { configured: boolean; urls: string[]; detail: string } {
    const urls = this.config.env.iceUrls;
    if (urls.length === 0) {
      return {
        configured: false,
        urls: [],
        detail:
          'No ICE servers configured. Browsers on symmetric NAT or CGNAT will have no audio path.',
      };
    }
    const turn = urls.filter((u) => u.startsWith('turn:') || u.startsWith('turns:'));
    if (turn.length && !this.config.env.turnSharedSecret) {
      return {
        configured: false,
        urls,
        detail:
          'TURN URLs are set but COTURN_SHARED_SECRET is missing, so no relay credential can be issued.',
      };
    }
    return {
      configured: true,
      urls,
      detail: `${turn.length} TURN URL(s), ${urls.length - turn.length} STUN URL(s); relay credentials expire after ${this.config.env.turnTtlSeconds}s.`,
    };
  }
}
