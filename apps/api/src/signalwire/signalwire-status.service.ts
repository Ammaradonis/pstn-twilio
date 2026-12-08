import { Inject, Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { SignalwireCheckState, SignalwireComponentDto } from '@pstn-twilio/shared';

import { PrismaService } from '../prisma/prisma.service';

/**
 * Last observed state of each moving part, written ONLY from real traffic: a directory
 * lookup that arrived, a dialplan decision, a CDR that was delivered, a host-agent
 * heartbeat that reported a gateway state. Nothing here is inferred from configuration,
 * so the diagnostics page can never show green for a part that has not been exercised.
 *
 * Writes are throttled per component (one per 15 s for a repeat of the same state) so
 * a REGISTER storm cannot turn into a write storm.
 */
@Injectable()
export class SignalwireStatusService {
  private readonly lastWrite = new Map<string, { state: string; at: number }>();

  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  async mark(
    component: string,
    state: SignalwireCheckState,
    detail: string | null,
    data?: Record<string, unknown>,
  ): Promise<void> {
    const previous = this.lastWrite.get(component);
    const now = Date.now();
    if (previous && previous.state === state && now - previous.at < 15_000 && !data) return;
    this.lastWrite.set(component, { state, at: now });
    const observedAt = new Date(now);
    await this.prisma.signalwireComponentStatus
      .upsert({
        where: { component },
        create: {
          component,
          state,
          detail,
          data: data as Prisma.InputJsonValue | undefined,
          observedAt,
        },
        update: { state, detail, data: data as Prisma.InputJsonValue | undefined, observedAt },
      })
      .catch(() => undefined);
  }

  async list(): Promise<SignalwireComponentDto[]> {
    const rows = await this.prisma.signalwireComponentStatus.findMany({
      orderBy: { component: 'asc' },
    });
    return rows.map((row) => ({
      component: row.component,
      state: (['pass', 'fail', 'warn', 'unknown', 'not_configured'].includes(row.state)
        ? row.state
        : 'unknown') as SignalwireCheckState,
      detail: row.detail,
      observedAt: row.observedAt.toISOString(),
    }));
  }
}
