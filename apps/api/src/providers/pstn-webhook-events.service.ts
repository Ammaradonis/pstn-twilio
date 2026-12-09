import { Injectable, Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { PstnProvider } from '@pstn-twilio/shared';

import { PrismaService } from '../prisma/prisma.service';

/**
 * The durable inbound-webhook ledger.
 *
 * A provider callback is persisted *before* it is acted on, and its `dedupeKey` is
 * unique. That gives three properties that matter when a carrier retries:
 *
 *  1. a duplicate callback is recognised and skipped without doing the work twice;
 *  2. a callback that failed to process is still on record, with its error, so a
 *     support question ("did we receive it?") has an answer;
 *  3. a rejected signature is recorded as `signatureValid = false` rather than
 *     disappearing, which is what makes an attack visible instead of silent.
 */

export interface WebhookRecordInput {
  provider: PstnProvider;
  eventType: string;
  dedupeKey: string;
  signatureValid: boolean;
  payload: Record<string, unknown>;
}

export type WebhookClaim = { duplicate: true; id: string } | { duplicate: false; id: string };

@Injectable()
export class PstnWebhookEventsService {
  private readonly logger = new Logger(PstnWebhookEventsService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Records the callback and reports whether this is the first time.
   *
   * The insert is the lock: a concurrent duplicate loses the unique constraint and
   * is reported as a duplicate, so two workers cannot both act on one callback.
   */
  async claim(input: WebhookRecordInput): Promise<WebhookClaim> {
    try {
      const row = await this.prisma.pstnWebhookEvent.create({
        data: {
          provider: input.provider,
          eventType: input.eventType,
          dedupeKey: input.dedupeKey,
          signatureValid: input.signatureValid,
          payload: input.payload as Prisma.InputJsonValue,
        },
        select: { id: true },
      });
      return { duplicate: false, id: row.id };
    } catch (error) {
      if (isUniqueViolation(error)) {
        const existing = await this.prisma.pstnWebhookEvent.findUnique({
          where: { dedupeKey: input.dedupeKey },
          select: { id: true },
        });
        return { duplicate: true, id: existing?.id ?? input.dedupeKey };
      }
      throw error;
    }
  }

  async markProcessed(id: string): Promise<void> {
    await this.prisma.pstnWebhookEvent
      .update({ where: { id }, data: { processedAt: new Date() } })
      .catch((error) =>
        this.logger.warn(`Could not mark webhook ${id} processed: ${String(error)}`),
      );
  }

  async markFailed(id: string, error: string): Promise<void> {
    await this.prisma.pstnWebhookEvent
      .update({
        where: { id },
        // Truncated: a provider error message is untrusted and unbounded.
        data: { error: error.slice(0, 500) },
      })
      .catch(() => undefined);
  }

  /** Recent callbacks for the diagnostics page. Payload bodies are redacted. */
  async recent(provider: PstnProvider, limit = 20) {
    const rows = await this.prisma.pstnWebhookEvent.findMany({
      where: { provider },
      orderBy: { createdAt: 'desc' },
      take: Math.min(Math.max(limit, 1), 100),
      select: {
        id: true,
        eventType: true,
        signatureValid: true,
        processedAt: true,
        error: true,
        createdAt: true,
      },
    });
    return rows;
  }
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { code?: string }).code === 'P2002'
  );
}
