import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { Prisma, SoftphoneMessage, TelephonyProvider } from '@prisma/client';
import {
  WS_EVENTS,
  pstnConversationKey,
  type PstnConversationDto,
  type PstnMessageDirection,
  type PstnMessageDto,
  type PstnMessagePageDto,
  type PstnMessageStatus,
  type PstnProvider,
  type WsPstnMessageEvent,
} from '@pstn-twilio/shared';

import { PrismaService } from '../prisma/prisma.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';

/**
 * Message storage shared by both carriers.
 *
 * Two guarantees, and they are the whole reason this is one service:
 *
 *  - **Idempotent by provider message id.** `(provider, providerMessageId)` is
 *    unique, so a re-delivered webhook or a retried send updates one row instead of
 *    creating two. A webhook that arrives twice produces one message and one
 *    unread count.
 *  - **Ownership is derived, never supplied.** An inbound message is attached to
 *    the owner of the *receiving* number, resolved from our own inventory. A
 *    message whose destination is not one of our numbers is stored unowned and is
 *    invisible to every portal.
 */

export interface RecordMessageInput {
  provider: PstnProvider;
  direction: PstnMessageDirection;
  fromE164: string;
  toE164: string;
  body: string;
  providerMessageId?: string | null;
  status: PstnMessageStatus;
  numberId?: string | null;
  userId?: string | null;
  errorCode?: string | null;
  errorDetail?: string | null;
  mediaMetadata?: Record<string, unknown> | null;
  providerMetadata?: Record<string, unknown> | null;
  sentAt?: Date | null;
  receivedAt?: Date | null;
}

@Injectable()
export class PstnMessagesService {
  private readonly logger = new Logger(PstnMessagesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly realtime: RealtimeGateway,
  ) {}

  // ------------------------------------------------------------------ writing

  /** Stores an outbound message the API has just asked the carrier to send. */
  async recordOutbound(input: RecordMessageInput): Promise<PstnMessageDto> {
    return this.upsert(input);
  }

  /**
   * Stores an inbound message. `userId` must have been resolved from the receiving
   * number by the caller; when it is null the row is kept for audit and shown to
   * nobody.
   */
  async recordInbound(input: RecordMessageInput): Promise<PstnMessageDto> {
    const dto = await this.upsert(input);
    if (dto.numberId) {
      const number = await this.prisma.softphoneNumber.findUnique({
        where: { id: dto.numberId },
        select: { userId: true },
      });
      if (number?.userId) this.emit(number.userId, input.provider, dto, 'received');
    }
    return dto;
  }

  private async upsert(input: RecordMessageInput): Promise<PstnMessageDto> {
    const conversationKey = pstnConversationKey(input.provider, input.fromE164, input.toE164);
    const data = {
      provider: input.provider as TelephonyProvider,
      userId: input.userId ?? null,
      phoneNumberId: input.numberId ?? null,
      providerMessageId: input.providerMessageId ?? null,
      conversationKey,
      direction: input.direction,
      fromE164: input.fromE164,
      toE164: input.toE164,
      body: input.body,
      status: input.status,
      errorCode: input.errorCode ?? null,
      errorDetail: input.errorDetail ?? null,
      mediaMetadata: (input.mediaMetadata ?? undefined) as Prisma.InputJsonValue | undefined,
      providerMetadata: (input.providerMetadata ?? undefined) as Prisma.InputJsonValue | undefined,
      sentAt: input.sentAt ?? null,
      receivedAt: input.receivedAt ?? null,
    };

    if (input.providerMessageId) {
      const existing = await this.prisma.softphoneMessage.findFirst({
        where: {
          provider: input.provider as TelephonyProvider,
          providerMessageId: input.providerMessageId,
        },
      });
      if (existing) {
        // A delivery-status callback is the normal case here: the row exists from
        // the send, and the callback updates its status rather than adding a row.
        const updated = await this.prisma.softphoneMessage.update({
          where: { id: existing.id },
          data: {
            status: input.status,
            errorCode: data.errorCode,
            errorDetail: data.errorDetail,
          },
        });
        return toMessageDto(updated);
      }
    }

    const created = await this.prisma.softphoneMessage.create({ data });
    return toMessageDto(created);
  }

  // ------------------------------------------------------------------ reading

  async list(
    userId: string,
    provider: PstnProvider,
    options: { cursor?: string; limit?: number; numberId?: string; conversationKey?: string } = {},
  ): Promise<PstnMessagePageDto> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
    const rows = await this.prisma.softphoneMessage.findMany({
      where: {
        userId,
        provider: provider as TelephonyProvider,
        ...(options.numberId ? { phoneNumberId: options.numberId } : {}),
        ...(options.conversationKey ? { conversationKey: options.conversationKey } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: limit + 1,
      ...(options.cursor ? { cursor: { id: options.cursor }, skip: 1 } : {}),
    });
    const hasMore = rows.length > limit;
    const items = rows.slice(0, limit).map(toMessageDto);
    return { items, nextCursor: hasMore ? (items[items.length - 1]?.id ?? null) : null };
  }

  /**
   * One row per peer conversation. Computed in code rather than SQL because the
   * grouping key is already stored, and because a `GROUP BY` that also needs the
   * last message body would be two queries anyway at this scale.
   */
  async conversations(userId: string, provider: PstnProvider): Promise<PstnConversationDto[]> {
    const rows = await this.prisma.softphoneMessage.findMany({
      where: { userId, provider: provider as TelephonyProvider },
      orderBy: { createdAt: 'desc' },
      take: 500,
      include: { phoneNumber: { select: { phoneNumberE164: true } } },
    });

    const byKey = new Map<string, PstnConversationDto>();
    const unread = new Map<string, number>();
    const counts = new Map<string, number>();

    for (const row of rows) {
      counts.set(row.conversationKey, (counts.get(row.conversationKey) ?? 0) + 1);
      if (row.direction === 'INBOUND' && !row.readAt) {
        unread.set(row.conversationKey, (unread.get(row.conversationKey) ?? 0) + 1);
      }
      if (byKey.has(row.conversationKey)) continue;
      const ours = row.direction === 'OUTBOUND' ? row.fromE164 : row.toE164;
      const peer = row.direction === 'OUTBOUND' ? row.toE164 : row.fromE164;
      const dto = toMessageDto(row);
      byKey.set(row.conversationKey, {
        conversationKey: row.conversationKey,
        peerE164: peer,
        numberId: row.phoneNumberId,
        numberE164: row.phoneNumber?.phoneNumberE164 ?? (ours || null),
        lastMessage: dto,
        unread: 0,
        messageCount: 0,
      });
    }

    return [...byKey.values()]
      .map((conversation) => ({
        ...conversation,
        unread: unread.get(conversation.conversationKey) ?? 0,
        messageCount: counts.get(conversation.conversationKey) ?? 0,
      }))
      .sort((a, b) => {
        const at = a.lastMessage?.createdAt ?? '';
        const bt = b.lastMessage?.createdAt ?? '';
        return bt.localeCompare(at);
      });
  }

  async thread(
    userId: string,
    provider: PstnProvider,
    conversationKey: string,
  ): Promise<PstnMessageDto[]> {
    const rows = await this.prisma.softphoneMessage.findMany({
      where: { userId, provider: provider as TelephonyProvider, conversationKey },
      orderBy: { createdAt: 'asc' },
      take: 500,
    });
    if (rows.length === 0) throw new NotFoundException('Conversation not found.');
    return rows.map(toMessageDto);
  }

  async markRead(
    userId: string,
    provider: PstnProvider,
    conversationKey: string,
  ): Promise<{ updated: number }> {
    const result = await this.prisma.softphoneMessage.updateMany({
      where: {
        userId,
        provider: provider as TelephonyProvider,
        conversationKey,
        direction: 'INBOUND',
        readAt: null,
      },
      data: { readAt: new Date() },
    });
    return { updated: result.count };
  }

  /** Unread total, for the portal badge. */
  async unreadCount(userId: string, provider: PstnProvider): Promise<number> {
    return this.prisma.softphoneMessage.count({
      where: {
        userId,
        provider: provider as TelephonyProvider,
        direction: 'INBOUND',
        readAt: null,
      },
    });
  }

  private emit(
    userId: string,
    provider: PstnProvider,
    message: PstnMessageDto,
    kind: 'received' | 'sent',
  ): void {
    const event: WsPstnMessageEvent = { provider, message };
    const name =
      provider === 'VOIPMS'
        ? kind === 'received'
          ? WS_EVENTS.VOIPMS_MESSAGE_RECEIVED
          : WS_EVENTS.VOIPMS_MESSAGE_SENT
        : kind === 'received'
          ? WS_EVENTS.TELNYX_MESSAGE_RECEIVED
          : WS_EVENTS.TELNYX_MESSAGE_SENT;
    try {
      this.realtime.emitToUser(userId, name, event);
    } catch (error) {
      this.logger.warn(`Message realtime emit failed: ${String(error)}`);
    }
  }
}

// ---------------------------------------------------------------------------

export function toMessageDto(row: SoftphoneMessage): PstnMessageDto {
  return {
    id: row.id,
    provider: row.provider as PstnProvider,
    direction: row.direction as PstnMessageDirection,
    status: row.status as PstnMessageStatus,
    fromE164: row.fromE164,
    toE164: row.toE164,
    body: row.body,
    providerMessageId: row.providerMessageId,
    numberId: row.phoneNumberId,
    errorDetail: row.errorDetail,
    sentAt: row.sentAt?.toISOString() ?? null,
    receivedAt: row.receivedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}
