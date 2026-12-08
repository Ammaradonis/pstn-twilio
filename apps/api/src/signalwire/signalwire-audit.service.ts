import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';

import { PrismaService } from '../prisma/prisma.service';

export interface SignalwireAuditEntry {
  userId?: string | null;
  action: string;
  entityType?: string;
  entityId?: string | null;
  ipAddress?: string | null;
  userAgent?: string | null;
  /** Never a password, token, SIP challenge or Authorization header. */
  metadata?: Record<string, unknown>;
}

const FORBIDDEN_KEYS = /pass(word)?|secret|token|authorization|a1|hash|credential|nonce/i;

/**
 * Append-only audit trail in `signalwire_audit_logs`, separate from the Twilio
 * `audit_logs` table. A write failure is logged and swallowed: auditing must never
 * be the reason a call is refused or a registration fails.
 */
@Injectable()
export class SignalwireAuditService {
  private readonly logger = new Logger(SignalwireAuditService.name);

  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  async log(entry: SignalwireAuditEntry): Promise<void> {
    try {
      await this.prisma.signalwireAuditLog.create({
        data: {
          userId: entry.userId ?? null,
          action: entry.action,
          entityType: entry.entityType ?? null,
          entityId: entry.entityId ?? null,
          ipAddress: entry.ipAddress ?? null,
          userAgent: entry.userAgent ? entry.userAgent.slice(0, 300) : null,
          metadata: entry.metadata ? (scrub(entry.metadata) as Prisma.InputJsonValue) : undefined,
        },
      });
    } catch (error) {
      this.logger.warn(
        `Audit write failed for ${entry.action}: ${error instanceof Error ? error.message : 'unknown'}`,
      );
    }
  }
}

/** Drops any key that looks like a secret, recursively. Defence in depth for callers. */
export function scrub(value: unknown, depth = 0): unknown {
  if (depth > 4 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => scrub(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.test(key)) continue;
    out[key] = scrub(inner, depth + 1);
  }
  return out;
}
