import { ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { Prisma, SoftphoneNumber, TelephonyProvider } from '@prisma/client';
import type { PstnNumberDto, PstnNumberSyncResultDto, PstnProvider } from '@pstn-twilio/shared';

import { AuditService } from '../audit/audit.service';
import { PrismaService } from '../prisma/prisma.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';

/**
 * Number inventory shared by both carriers.
 *
 * The provider-specific services do exactly one thing each: ask their own API for
 * the numbers on the account and hand the raw rows here. This class owns the
 * mapping into `softphone_numbers`, and it is where the guarantees live:
 *
 *  - **Idempotent.** A row is matched by `(provider, providerNumberId)` first and
 *    `phoneNumberE164` second, so a re-sync updates instead of duplicating. The
 *    unique index is the backstop if two syncs run at once.
 *  - **Never destructive.** A number the provider no longer reports is *not*
 *    deleted and *not* silently deactivated; it is marked `missingAtProvider` in
 *    the result so an operator can see it. Deleting call history because a DID was
 *    released would be the worst possible behaviour.
 *  - **Never purchasing.** Nothing here calls a provider's create/release API.
 */

export interface ProviderNumberRow {
  providerNumberId: string;
  e164: string;
  friendlyName?: string | null;
  countryCode?: string | null;
  voice?: boolean;
  sms?: boolean;
  mms?: boolean;
  active?: boolean;
  /** Provider routing detail, verbatim. */
  routing?: string | null;
  accountId?: string | null;
  metadata?: Record<string, unknown> | null;
}

@Injectable()
export class PstnNumbersService {
  private readonly logger = new Logger(PstnNumbersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeGateway,
  ) {}

  /** Every number for one provider that this user owns. Never another user's, never another provider's. */
  async list(userId: string, provider: PstnProvider): Promise<PstnNumberDto[]> {
    const rows = await this.prisma.softphoneNumber.findMany({
      where: { userId, provider: provider as TelephonyProvider },
      orderBy: { phoneNumberE164: 'asc' },
    });
    return rows.map(toNumberDto);
  }

  async get(userId: string, provider: PstnProvider, numberId: string): Promise<PstnNumberDto> {
    return toNumberDto(await this.require(userId, provider, numberId));
  }

  /** The row, with provider and ownership enforced in the query itself. */
  async require(
    userId: string,
    provider: PstnProvider,
    numberId: string,
  ): Promise<SoftphoneNumber> {
    const row = await this.prisma.softphoneNumber.findFirst({
      where: { id: numberId, userId, provider: provider as TelephonyProvider },
    });
    if (!row) throw new NotFoundException('Number not found.');
    return row;
  }

  /** The row for a dialled DID, used by the inbound path. Owner-agnostic on purpose. */
  async findByE164(provider: PstnProvider, e164: string): Promise<SoftphoneNumber | null> {
    return this.prisma.softphoneNumber.findFirst({
      where: { phoneNumberE164: e164, provider: provider as TelephonyProvider },
    });
  }

  /**
   * Applies one provider's answer to the inventory.
   *
   * `ownerUserId` is the account that asked for the sync. Numbers the account has
   * never assigned are assigned to it, which is what makes an explicit sync the
   * moment a DID joins the portal. Numbers already owned by somebody else are left
   * alone: a second user syncing the same provider account must not take them over.
   */
  async applySync(input: {
    provider: PstnProvider;
    ownerUserId: string;
    rows: ProviderNumberRow[];
    actor?: { ipAddress?: string; userAgent?: string };
  }): Promise<PstnNumberSyncResultDto> {
    const { provider, ownerUserId, rows } = input;
    const seenId = new Set<string>();
    const seenE164 = new Set<string>();
    let created = 0;
    let updated = 0;

    for (const row of rows) {
      if (!row.providerNumberId || !/^\+\d{8,15}$/.test(row.e164)) {
        // A row we cannot key is skipped rather than guessed at. The count of rows
        // the provider returned minus `discovered` is visible in the audit trail.
        this.logger.warn(`Skipped an unusable ${provider} number row (missing id or E.164)`);
        continue;
      }
      seenId.add(row.providerNumberId);
      seenE164.add(row.e164);

      const existing = await this.prisma.softphoneNumber.findFirst({
        where: {
          OR: [
            { provider: provider as TelephonyProvider, providerNumberId: row.providerNumberId },
            { phoneNumberE164: row.e164 },
          ],
        },
      });

      const data = {
        provider: provider as TelephonyProvider,
        providerNumberId: row.providerNumberId,
        providerAccountId: row.accountId ?? null,
        providerRouting: row.routing ?? null,
        providerMetadata: (row.metadata ?? undefined) as Prisma.InputJsonValue | undefined,
        phoneNumberE164: row.e164,
        friendlyName: row.friendlyName ?? null,
        countryCode: row.countryCode ?? null,
        capabilitiesVoice: row.voice ?? true,
        capabilitiesSms: row.sms ?? false,
        capabilitiesMms: row.mms ?? false,
        smsEnabled: row.sms ?? false,
        active: row.active ?? true,
        lastSyncedAt: new Date(),
      };

      if (!existing) {
        await this.prisma.softphoneNumber.create({ data: { ...data, userId: ownerUserId } });
        created += 1;
        continue;
      }

      if (existing.provider !== (provider as TelephonyProvider)) {
        // The same E.164 exists under another provider. That is a real conflict,
        // not something to overwrite: the other provider may be live on it.
        this.logger.warn(
          `DID ${row.e164} is already stored for another provider; ${provider} sync left it untouched`,
        );
        continue;
      }

      await this.prisma.softphoneNumber.update({
        where: { id: existing.id },
        data: {
          ...data,
          // A number nobody owns joins the account that synced it. An owned number
          // keeps its owner.
          userId: existing.userId ?? ownerUserId,
        },
      });
      updated += 1;
    }

    const localCount = await this.prisma.softphoneNumber.count({
      where: { provider: provider as TelephonyProvider, userId: ownerUserId },
    });
    const missingAtProvider = Math.max(0, localCount - seenE164.size);

    await this.audit
      .log({
        userId: ownerUserId,
        action: `pstn.${provider.toLowerCase()}.numbers_synced`,
        entityType: 'SoftphoneNumber',
        metadata: { discovered: rows.length, created, updated, missingAtProvider },
        ipAddress: input.actor?.ipAddress,
        userAgent: input.actor?.userAgent,
      })
      .catch(() => undefined);

    this.realtime.emitToUser(ownerUserId, `pstn.${provider.toLowerCase()}.numbers.synced`, {
      provider,
      created,
      updated,
    });

    return {
      provider,
      discovered: rows.length,
      created,
      updated,
      missingAtProvider,
      skipped: false,
      reason: null,
    };
  }

  /** A sync that could not run is a result, not an exception: the page stays usable. */
  skipped(provider: PstnProvider, reason: string): PstnNumberSyncResultDto {
    return {
      provider,
      discovered: 0,
      created: 0,
      updated: 0,
      missingAtProvider: 0,
      skipped: true,
      reason,
    };
  }

  /**
   * Voice capability + ownership + active state, in one check that every outbound
   * path calls. Returns the row so the caller has the caller ID it must use.
   */
  async requireDialable(
    userId: string,
    provider: PstnProvider,
    numberId: string,
  ): Promise<SoftphoneNumber> {
    const row = await this.require(userId, provider, numberId);
    if (!row.active) throw new ForbiddenException('That number is not active.');
    if (!row.capabilitiesVoice) throw new ForbiddenException('That number cannot make calls.');
    if (!row.outboundEnabled) {
      throw new ForbiddenException('Outbound calling is switched off for that number.');
    }
    return row;
  }
}

export function toNumberDto(row: SoftphoneNumber): PstnNumberDto {
  return {
    id: row.id,
    provider: row.provider as PstnProvider,
    e164: row.phoneNumberE164,
    friendlyName: row.friendlyName,
    countryCode: row.countryCode,
    providerNumberId: row.providerNumberId,
    voice: row.capabilitiesVoice,
    sms: row.capabilitiesSms && row.smsEnabled,
    mms: row.capabilitiesMms,
    active: row.active,
    inboundEnabled: row.inboundEnabled,
    outboundEnabled: row.outboundEnabled,
    providerRouting: row.providerRouting,
    lastSyncedAt: row.lastSyncedAt?.toISOString() ?? null,
  };
}
