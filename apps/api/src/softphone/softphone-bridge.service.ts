import { Injectable, Logger } from '@nestjs/common';
import type { Prisma, SoftphoneBridgeCommand } from '@prisma/client';

import { PrismaService } from '../prisma/prisma.service';

/**
 * The durable API → FreeSWITCH command queue.
 *
 * The media server is never exposed to the internet, so the API cannot call it.
 * Instead the bridge polls this queue over its authenticated channel, executes the
 * commands against the Event Socket, and reports the outcome. Two consequences are
 * intentional:
 *
 *   - **No command is lost.** A bridge restart, an API deploy or a network blip
 *     leaves the row PENDING; the next poll picks it up.
 *   - **No command escapes the allowlist.** The bridge only knows these kinds.
 *     There is no `fs_cli` passthrough, so a stolen API credential cannot run
 *     arbitrary FreeSWITCH commands.
 */

export const BRIDGE_COMMAND_KINDS = [
  'hangup',
  'hold',
  'unhold',
  'dtmf',
  'transfer',
  'cancel_other_legs',
  'decline',
  'flush_registration',
  'probe',
] as const;
export type BridgeCommandKind = (typeof BRIDGE_COMMAND_KINDS)[number];

export const BRIDGE_COMMAND_STATES = ['PENDING', 'CLAIMED', 'DONE', 'FAILED', 'EXPIRED'] as const;
export type BridgeCommandState = (typeof BRIDGE_COMMAND_STATES)[number];

/** A command claimed but never acknowledged by a bridge that then died. */
const CLAIM_LEASE_MS = 30_000;

@Injectable()
export class SoftphoneBridgeService {
  private readonly logger = new Logger(SoftphoneBridgeService.name);

  constructor(private readonly prisma: PrismaService) {}

  async enqueue(input: {
    kind: BridgeCommandKind;
    providerCallId?: string | null;
    payload: Record<string, unknown>;
    ttlSeconds?: number;
  }): Promise<SoftphoneBridgeCommand> {
    return this.prisma.softphoneBridgeCommand.create({
      data: {
        kind: input.kind,
        providerCallId: input.providerCallId ?? null,
        payload: input.payload as Prisma.InputJsonValue,
        expiresAt: new Date(Date.now() + (input.ttlSeconds ?? 120) * 1000),
      },
    });
  }

  /**
   * Claims up to `limit` ready commands for the bridge.
   *
   * Claiming is an `updateMany` guarded on `status: 'PENDING'`, so two pollers
   * racing the same row cannot both execute it. A previously CLAIMED row whose
   * lease expired is also claimable, which is what recovers from a bridge that
   * died mid-execution.
   */
  async claim(limit: number): Promise<SoftphoneBridgeCommand[]> {
    const now = new Date();
    await this.prisma.softphoneBridgeCommand.updateMany({
      where: { status: 'PENDING', expiresAt: { lt: now } },
      data: { status: 'EXPIRED', completedAt: now },
    });

    const ready = await this.prisma.softphoneBridgeCommand.findMany({
      where: {
        expiresAt: { gt: now },
        OR: [
          { status: 'PENDING' },
          { status: 'CLAIMED', claimedAt: { lt: new Date(now.getTime() - CLAIM_LEASE_MS) } },
        ],
      },
      orderBy: { createdAt: 'asc' },
      take: Math.min(Math.max(limit, 1), 50),
    });

    const claimed: SoftphoneBridgeCommand[] = [];
    for (const command of ready) {
      const result = await this.prisma.softphoneBridgeCommand.updateMany({
        where: { id: command.id, status: command.status, claimedAt: command.claimedAt ?? null },
        data: { status: 'CLAIMED', claimedAt: now, attempts: { increment: 1 } },
      });
      if (result.count === 1) claimed.push({ ...command, status: 'CLAIMED', claimedAt: now });
    }
    return claimed;
  }

  async complete(
    id: string,
    outcome: { ok: boolean; result?: unknown; error?: string },
  ): Promise<void> {
    await this.prisma.softphoneBridgeCommand
      .update({
        where: { id },
        data: {
          status: outcome.ok ? 'DONE' : 'FAILED',
          completedAt: new Date(),
          result:
            outcome.result === undefined ? undefined : (outcome.result as Prisma.InputJsonValue),
          error: outcome.error?.slice(0, 500) ?? null,
        },
      })
      .catch((error) =>
        this.logger.warn(`Could not record bridge outcome for ${id}: ${String(error)}`),
      );
  }

  /** Housekeeping, called on a timer by the module. */
  async prune(olderThanMs = 48 * 60 * 60 * 1000): Promise<number> {
    const result = await this.prisma.softphoneBridgeCommand.deleteMany({
      where: {
        status: { in: ['DONE', 'FAILED', 'EXPIRED'] },
        createdAt: { lt: new Date(Date.now() - olderThanMs) },
      },
    });
    return result.count;
  }

  /** Counts for diagnostics. */
  async backlog(): Promise<{ pending: number; failedRecently: number }> {
    const since = new Date(Date.now() - 15 * 60 * 1000);
    const [pending, failedRecently] = await Promise.all([
      this.prisma.softphoneBridgeCommand.count({
        where: { status: { in: ['PENDING', 'CLAIMED'] } },
      }),
      this.prisma.softphoneBridgeCommand.count({
        where: { status: 'FAILED', completedAt: { gte: since } },
      }),
    ]);
    return { pending, failedRecently };
  }
}
