import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  type SignalwireAccountReadinessDto,
  type SignalwireCallerIdDto,
  type SignalwireSuppressionDto,
} from '@pstn-twilio/shared';

import { PrismaService } from '../prisma/prisma.service';

import { SignalwireAuditService } from './signalwire-audit.service';
import { maskSignalwireNumber } from './signalwire-crypto';
import type { SignalwirePrincipal } from './signalwire-identity.service';
import { signalwireListNumber, toSignalwireCallerIdDto } from './signalwire-portal.service';
import { SignalwireRestClient, SignalwireRestError } from './signalwire-rest.client';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** E.164: `+`, country code 1-9, 7 to 15 digits in total (same shape the bridge XML accepts). */
const SIGNALWIRE_CALLER_ID_E164 = /^\+[1-9]\d{6,14}$/;

/**
 * Owner-only operations. None of them creates, buys or changes anything at SignalWire:
 * a caller ID is registered here only after a READ-ONLY lookup confirms SignalWire already
 * lists it as a purchased number or a verified caller ID in this space.
 */
@Injectable()
export class SignalwireAdminService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(SignalwireRestClient) private readonly rest: SignalwireRestClient,
    @Inject(SignalwireAuditService) private readonly audit: SignalwireAuditService,
  ) {}

  accountReadiness(force: boolean): Promise<SignalwireAccountReadinessDto> {
    return this.rest.readiness(force);
  }

  async callerIds(): Promise<
    (SignalwireCallerIdDto & { userId: string | null; verifiedAt: string | null })[]
  > {
    const rows = await this.prisma.signalwireCallerId.findMany({ orderBy: { createdAt: 'asc' } });
    return rows.map((row) => ({
      ...toSignalwireCallerIdDto(row),
      userId: row.userId,
      verifiedAt: row.verifiedAt?.toISOString() ?? null,
    }));
  }

  async createCallerId(
    owner: SignalwirePrincipal,
    input: { e164: string; label?: string; userId?: string; gatewayName?: string },
  ): Promise<SignalwireCallerIdDto> {
    const e164 = input.e164.trim();
    // Any E.164 number SignalWire itself lists as purchased or verified in this space (checked
    // below, read-only). A verified caller ID may be a non-US number (the owner's is). Only the
    // DESTINATION is limited to US/Canada (dial policy + the bridge XML), not the caller ID.
    if (!SIGNALWIRE_CALLER_ID_E164.test(e164)) {
      throw new BadRequestException(
        'A SignalWire caller ID must be an E.164 number such as +1NXXNXXXXXX.',
      );
    }
    const userId = input.userId ?? owner.id;
    await this.requireUser(userId);
    const existing = await this.prisma.signalwireCallerId.findUnique({ where: { e164 } });
    if (existing) throw new ConflictException('This caller ID is already registered.');
    const confirmed = await this.confirm(e164);
    const row = await this.prisma.signalwireCallerId.create({
      data: {
        e164,
        label: input.label?.trim() || null,
        userId,
        kind: confirmed.kind,
        providerResourceId: confirmed.resourceId,
        gatewayName: input.gatewayName ?? null,
        verifiedAt: new Date(),
      },
    });
    await this.audit.log({
      userId: owner.id,
      action: 'signalwire.caller_id_registered',
      entityType: 'SignalwireCallerId',
      entityId: row.id,
      metadata: {
        number: maskSignalwireNumber(e164),
        kind: confirmed.kind,
        assignedTo: userId,
        gateway: row.gatewayName,
      },
    });
    return toSignalwireCallerIdDto(row);
  }

  async updateCallerId(
    owner: SignalwirePrincipal,
    id: string,
    input: { label?: string; active?: boolean; gatewayName?: string },
  ): Promise<SignalwireCallerIdDto> {
    if (!UUID.test(id)) throw new NotFoundException('Unknown caller ID.');
    const row = await this.prisma.signalwireCallerId.findUnique({ where: { id } });
    if (!row) throw new NotFoundException('Unknown caller ID.');
    const updated = await this.prisma.signalwireCallerId.update({
      where: { id },
      data: { label: input.label?.trim(), active: input.active, gatewayName: input.gatewayName },
    });
    await this.audit.log({
      userId: owner.id,
      action: 'signalwire.caller_id_updated',
      entityType: 'SignalwireCallerId',
      entityId: id,
      metadata: { fields: Object.keys(input) },
    });
    return toSignalwireCallerIdDto(updated);
  }

  /** Re-confirms with SignalWire (read-only) that the number is still purchased or verified. */
  async reverifyCallerId(owner: SignalwirePrincipal, id: string): Promise<SignalwireCallerIdDto> {
    if (!UUID.test(id)) throw new NotFoundException('Unknown caller ID.');
    const row = await this.prisma.signalwireCallerId.findUnique({ where: { id } });
    if (!row) throw new NotFoundException('Unknown caller ID.');
    let confirmed: { kind: 'PURCHASED' | 'VERIFIED'; resourceId: string } | null = null;
    try {
      confirmed = await this.confirm(row.e164);
    } catch (error) {
      if (!(error instanceof ConflictException)) throw error;
    }
    const updated = await this.prisma.signalwireCallerId.update({
      where: { id },
      data: confirmed
        ? { kind: confirmed.kind, providerResourceId: confirmed.resourceId, verifiedAt: new Date() }
        : // No longer listed: the intent path refuses a caller ID without verifiedAt.
          { verifiedAt: null },
    });
    await this.audit.log({
      userId: owner.id,
      action: confirmed ? 'signalwire.caller_id_reverified' : 'signalwire.caller_id_unverified',
      entityType: 'SignalwireCallerId',
      entityId: id,
    });
    return toSignalwireCallerIdDto(updated);
  }

  private async confirm(
    e164: string,
  ): Promise<{ kind: 'PURCHASED' | 'VERIFIED'; resourceId: string }> {
    let confirmed: { kind: 'PURCHASED' | 'VERIFIED'; resourceId: string } | null;
    try {
      confirmed = await this.rest.confirmCallerId(e164);
    } catch (error) {
      if (error instanceof SignalwireRestError) {
        throw new ServiceUnavailableException(
          `Could not confirm the number with SignalWire: ${error.message}`,
        );
      }
      throw error;
    }
    if (!confirmed) {
      throw new ConflictException(
        'SignalWire does not list this number as purchased or as a verified caller ID in this space. It cannot be used as a caller ID.',
      );
    }
    return confirmed;
  }

  // -------------------------------------------------------------------------
  // Suppression list
  // -------------------------------------------------------------------------

  async suppressions(): Promise<SignalwireSuppressionDto[]> {
    const rows = await this.prisma.signalwireSuppression.findMany({
      orderBy: { createdAt: 'desc' },
      take: 1000,
    });
    return rows.map((row) => ({
      e164: row.e164,
      reason: row.reason,
      createdAt: row.createdAt.toISOString(),
    }));
  }

  async suppress(
    owner: SignalwirePrincipal,
    number: string,
    reason: string,
  ): Promise<SignalwireSuppressionDto> {
    const e164 = signalwireListNumber(number);
    const row = await this.prisma.signalwireSuppression.upsert({
      where: { e164 },
      create: { e164, reason: reason.trim(), addedByUserId: owner.id },
      update: { reason: reason.trim() },
    });
    await this.audit.log({
      userId: owner.id,
      action: 'signalwire.suppression_added',
      metadata: { number: maskSignalwireNumber(e164) },
    });
    return { e164: row.e164, reason: row.reason, createdAt: row.createdAt.toISOString() };
  }

  async unsuppress(owner: SignalwirePrincipal, number: string): Promise<{ deleted: boolean }> {
    const e164 = signalwireListNumber(number);
    const result = await this.prisma.signalwireSuppression.deleteMany({ where: { e164 } });
    await this.audit.log({
      userId: owner.id,
      action: 'signalwire.suppression_removed',
      metadata: { number: maskSignalwireNumber(e164) },
    });
    return { deleted: result.count > 0 };
  }

  // -------------------------------------------------------------------------
  // Access grants
  // -------------------------------------------------------------------------

  async access(): Promise<
    {
      userId: string;
      email: string | null;
      enabled: boolean;
      note: string | null;
      updatedAt: string;
    }[]
  > {
    const grants = await this.prisma.signalwireAccess.findMany({ orderBy: { updatedAt: 'desc' } });
    const users = grants.length
      ? await this.prisma.user.findMany({
          where: { id: { in: grants.map((g) => g.userId) } },
          select: { id: true, email: true },
        })
      : [];
    const email = new Map(users.map((u) => [u.id, u.email]));
    return grants.map((g) => ({
      userId: g.userId,
      email: email.get(g.userId) ?? null,
      enabled: g.enabled,
      note: g.note,
      updatedAt: g.updatedAt.toISOString(),
    }));
  }

  async setAccess(owner: SignalwirePrincipal, userId: string, enabled: boolean, note?: string) {
    await this.requireUser(userId);
    const row = await this.prisma.signalwireAccess.upsert({
      where: { userId },
      create: { userId, enabled, note: note?.trim() || null, grantedBy: owner.id },
      update: { enabled, note: note?.trim() || undefined, grantedBy: owner.id },
    });
    if (!enabled) {
      // Revoking access also ends registration: the directory refuses at the next challenge.
      await this.prisma.signalwireSipCredential.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    }
    await this.audit.log({
      userId: owner.id,
      action: enabled ? 'signalwire.access_granted' : 'signalwire.access_revoked',
      entityId: userId,
    });
    return { userId: row.userId, enabled: row.enabled };
  }

  /** Read-only lookup of an existing account. Never creates or edits a user. */
  private async requireUser(userId: string): Promise<void> {
    if (!UUID.test(userId)) throw new NotFoundException('Unknown user.');
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, disabledAt: true },
    });
    if (!user || user.disabledAt) throw new NotFoundException('Unknown or disabled user.');
  }
}
