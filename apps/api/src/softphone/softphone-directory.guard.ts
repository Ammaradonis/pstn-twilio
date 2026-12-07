import {
  CanActivate,
  ExecutionContext,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request } from 'express';

import { signaturesMatch } from './softphone-credentials';
import { SoftphoneConfig } from './softphone.config';

/**
 * Authenticates FreeSWITCH's `mod_xml_curl` directory lookups.
 *
 * This is deliberately a *separate* mechanism from `SoftphoneBridgeGuard`. The bridge is
 * our own code and signs the request body with an HMAC; `mod_xml_curl` is FreeSWITCH
 * posting a form-encoded lookup and **cannot** compute an HMAC, so asking it to would be
 * a configuration that can never work.
 *
 * What it can do is send HTTP basic credentials, so:
 *
 *   1. `FREESWITCH_XML_CURL_SECRET` is compared against the supplied password with a
 *      timing-safe compare;
 *   2. the endpoint is only reachable over HTTPS;
 *   3. the deployment restricts the source to the media server's address, and the
 *      firewall matrix records that obligation;
 *   4. a failure returns an empty `<section/>` rather than an error, because returning
 *      5xx makes FreeSWITCH retry and hides the misconfiguration.
 *
 * Rejected requests are logged with the reason only — never the credential.
 */
@Injectable()
export class SoftphoneDirectoryGuard implements CanActivate {
  private readonly logger = new Logger(SoftphoneDirectoryGuard.name);

  constructor(private readonly config: SoftphoneConfig) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<Request>();
    const secret = this.config.env.xmlCurlSecret;

    if (!secret) {
      // Not configured means the directory binding must never accept a lookup.
      this.logger.warn('Rejected xml_curl directory lookup: FREESWITCH_XML_CURL_SECRET is not set');
      throw new UnauthorizedException('Directory lookup is not configured.');
    }

    const supplied = passwordFrom(request.headers.authorization);
    if (!supplied || !signaturesMatch(secret, supplied)) {
      this.logger.warn('Rejected xml_curl directory lookup: bad or missing credentials');
      throw new UnauthorizedException('Directory lookup rejected.');
    }

    return true;
  }
}

/** Extracts the password from an `Authorization: Basic user:password` header. */
export function passwordFrom(header: string | undefined): string | null {
  if (typeof header !== 'string') return null;
  const match = /^Basic\s+(.+)$/i.exec(header.trim());
  if (!match) return null;
  try {
    const decoded = Buffer.from(match[1]!, 'base64').toString('utf8');
    const index = decoded.indexOf(':');
    if (index === -1) return null;
    const password = decoded.slice(index + 1);
    return password.length > 0 ? password : null;
  } catch {
    return null;
  }
}
