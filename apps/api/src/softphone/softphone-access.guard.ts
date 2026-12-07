import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import type { Request } from 'express';

import { PrismaService } from '../prisma/prisma.service';

export interface SoftphoneAuthUser {
  id: string;
  email: string;
  role: string;
  experience: string;
  softphoneAccess: boolean;
}

/**
 * Server-side gate for `/api/softphone/*`.
 *
 * This is deliberately **not** `VoiceExperienceGuard` and deliberately not derived
 * from `User.experience`. The new portal is a separate provider with its own
 * runtime; an account may be a voice-app user, a console user, both, or neither,
 * and access to it is a capability of its own (`User.softphoneAccess`).
 *
 * It runs after `JwtAuthGuard`, so `request.user` is already the verified user.
 */
@Injectable()
export class SoftphoneAccessGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<Request & { user?: { id?: string } }>();
    const userId = request.user?.id;
    if (!userId)
      throw new ForbiddenException('Softphone access requires an authenticated session.');

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { softphoneAccess: true, disabledAt: true },
    });

    if (!user || user.disabledAt) {
      throw new ForbiddenException('Softphone access is not enabled for this account.');
    }
    if (!user.softphoneAccess) {
      throw new ForbiddenException('Softphone access is not enabled for this account.');
    }
    return true;
  }
}
