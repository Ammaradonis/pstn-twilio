import { ForbiddenException, Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';

import { PrismaService } from '../prisma/prisma.service';

import { SignalwireConfig } from './signalwire.config';

/**
 * The authentication contract between the SignalWire API and the existing identity system.
 *
 * CONTRACT (docs/signalwire/01-ARCHITECTURE.md §5):
 *   1. The browser presents the session JWT the main API issued at /api/auth/login.
 *   2. It is verified here with the same `JWT_SECRET`, HS256 only, expiry enforced.
 *   3. `sub` is re-read from `users` on every request (read-only `findUnique`), so a
 *      disabled or deleted account loses access immediately, exactly as the main API's
 *      `JwtStrategy` does. Nothing here writes to `users` or `sessions`.
 *   4. Access to the SignalWire platform is a separate grant: OWNER-role users, or users
 *      with an enabled `signalwire_access` row. Holding a valid session is not enough.
 *
 * This process does not mount the main API's AuthModule, so it can never issue a token,
 * change a password or serve /api/auth/*.
 */

export interface SignalwirePrincipal {
  id: string;
  email: string;
  role: string;
}

@Injectable()
export class SignalwireIdentityService {
  private readonly jwt: JwtService;

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(SignalwireConfig) private readonly config: SignalwireConfig,
  ) {
    this.jwt = new JwtService({});
  }

  /** Verifies the token and loads the account. Throws 401 for anything wrong. */
  async authenticate(token: string | null | undefined): Promise<SignalwirePrincipal> {
    const secret = this.config.env.jwtSecret;
    if (!secret || !token) throw new UnauthorizedException('Sign in again.');
    let payload: { sub?: unknown };
    try {
      payload = await this.jwt.verifyAsync<{ sub?: unknown }>(token, {
        secret,
        algorithms: ['HS256'],
      });
    } catch {
      throw new UnauthorizedException('Your session expired. Sign in again.');
    }
    if (typeof payload.sub !== 'string' || !payload.sub)
      throw new UnauthorizedException('Sign in again.');
    const user = await this.prisma.user.findUnique({
      where: { id: payload.sub },
      select: { id: true, email: true, role: true, disabledAt: true },
    });
    if (!user || user.disabledAt) throw new UnauthorizedException('This account cannot sign in.');
    return { id: user.id, email: user.email, role: user.role };
  }

  /** The SignalWire grant. Throws 403 when the account may not use this platform. */
  async requireAccess(principal: SignalwirePrincipal): Promise<void> {
    if (principal.role === 'OWNER') return;
    const grant = await this.prisma.signalwireAccess.findUnique({
      where: { userId: principal.id },
    });
    if (!grant?.enabled) {
      throw new ForbiddenException('SignalWire access has not been granted to this account.');
    }
  }

  /** Same check for the switch's directory path, which has a user id but no token. */
  async userMayUsePlatform(userId: string): Promise<boolean> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, role: true, disabledAt: true },
    });
    if (!user || user.disabledAt) return false;
    if (user.role === 'OWNER') return true;
    const grant = await this.prisma.signalwireAccess.findUnique({ where: { userId } });
    return Boolean(grant?.enabled);
  }

  /**
   * Owner-only: granting access, registering caller IDs and editing the suppression list
   * change who can call and as whom, so they are not delegated to ADMIN.
   */
  isOwner(principal: SignalwirePrincipal): boolean {
    return principal.role === 'OWNER';
  }
}
