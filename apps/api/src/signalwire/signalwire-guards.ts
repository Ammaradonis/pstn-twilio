import {
  CanActivate,
  createParamDecorator,
  ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request } from 'express';

import { signalwireSafeEqual } from './signalwire-crypto';
import { SignalwireIdentityService, type SignalwirePrincipal } from './signalwire-identity.service';
import { SIGNALWIRE_FS_BASIC_USER, SignalwireConfig } from './signalwire.config';

type SignalwireRequest = Request & { signalwireUser?: SignalwirePrincipal };

function bearer(req: Request): string | null {
  const header = req.headers.authorization ?? '';
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return match ? match[1].trim() : null;
}

/** Authenticated application user with a SignalWire grant. */
@Injectable()
export class SignalwireUserGuard implements CanActivate {
  constructor(
    @Inject(SignalwireIdentityService) private readonly identity: SignalwireIdentityService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<SignalwireRequest>();
    const principal = await this.identity.authenticate(bearer(req));
    await this.identity.requireAccess(principal);
    req.signalwireUser = principal;
    return true;
  }
}

/** OWNER only. Runs on its own (it authenticates if `SignalwireUserGuard` did not). */
@Injectable()
export class SignalwireOwnerGuard implements CanActivate {
  constructor(
    @Inject(SignalwireIdentityService) private readonly identity: SignalwireIdentityService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<SignalwireRequest>();
    const principal = req.signalwireUser ?? (await this.identity.authenticate(bearer(req)));
    if (!this.identity.isOwner(principal))
      throw new ForbiddenException('Only the account owner can do this.');
    req.signalwireUser = principal;
    return true;
  }
}

export const SignalwireUser = createParamDecorator((_: unknown, context: ExecutionContext) => {
  const req = context.switchToHttp().getRequest<SignalwireRequest>();
  if (!req.signalwireUser) throw new UnauthorizedException();
  return req.signalwireUser;
});

/** The caller's address as Fly's edge reported it, falling back to the socket. */
export function signalwireClientIp(req: Request): string {
  const fly = req.headers['fly-client-ip'];
  if (typeof fly === 'string' && fly) return fly.trim();
  return req.ip ?? req.socket?.remoteAddress ?? '';
}

/**
 * The switch-facing endpoints: `mod_xml_curl` (directory, dialplan), `mod_json_cdr`, and
 * the host agent. None of these is a user, so none carries a JWT.
 *
 * Authentication is HTTP Basic with `SIGNALWIRE_FS_SHARED_SECRET` (mod_xml_curl and
 * mod_json_cdr can send Basic credentials but cannot sign a body), compared in constant
 * time, plus an optional source-address allowlist (`SIGNALWIRE_FS_ALLOWED_IPS`).
 * `Fly-Client-IP` is set by Fly's proxy from the TCP peer and overwritten if a client
 * sends it, so it is the address to check on Fly.
 *
 * Fails closed: no secret configured → every request refused.
 */
@Injectable()
export class SignalwireSwitchGuard implements CanActivate {
  private readonly logger = new Logger(SignalwireSwitchGuard.name);

  constructor(@Inject(SignalwireConfig) private readonly config: SignalwireConfig) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<Request>();
    const secret = this.config.env.fsSecret;
    if (!secret) {
      this.logger.warn('Switch request refused: SIGNALWIRE_FS_SHARED_SECRET is not configured');
      throw new UnauthorizedException();
    }
    const allowed = this.config.env.fsAllowedIps;
    if (allowed.length > 0) {
      const ip = signalwireClientIp(req);
      if (!allowed.includes(ip)) {
        this.logger.warn('Switch request refused: source address not in SIGNALWIRE_FS_ALLOWED_IPS');
        throw new UnauthorizedException();
      }
    }
    const header = req.headers.authorization ?? '';
    const match = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(header);
    if (!match) throw new UnauthorizedException();
    const decoded = Buffer.from(match[1], 'base64').toString('utf8');
    const colon = decoded.indexOf(':');
    if (colon < 0) throw new UnauthorizedException();
    const user = decoded.slice(0, colon);
    const password = decoded.slice(colon + 1);
    // Evaluate both comparisons so timing does not reveal which half was wrong.
    const userOk = signalwireSafeEqual(user, SIGNALWIRE_FS_BASIC_USER);
    const passwordOk = signalwireSafeEqual(password, secret);
    if (!userOk || !passwordOk) {
      this.logger.warn('Switch request refused: bad Basic credentials');
      throw new UnauthorizedException();
    }
    return true;
  }
}
