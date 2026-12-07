import { Body, Controller, Get, Post, Query, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Prisma } from '@prisma/client';

import { PrismaService } from '../prisma/prisma.service';

import { SoftphoneBridgeGuard } from './softphone-bridge.guard';
import { SoftphoneBridgeService } from './softphone-bridge.service';
import { SoftphoneCdrService, type BridgeEvent } from './softphone-cdr.service';
import { SoftphoneRecordingsService } from './softphone-recordings.service';

/**
 * The FreeSWITCH bridge's control plane.
 *
 * Every route here is authenticated by `SoftphoneBridgeGuard` (HMAC + timestamp +
 * single-use nonce), never by a JWT, because FreeSWITCH is not a user. None of it is
 * reachable from a browser.
 *
 * The bridge polls; the API never dials out to the media server. That is what makes
 * "no inbound management port on FreeSWITCH" a real property rather than a wish.
 *
 * The `mod_xml_curl` directory lookup is NOT here — it has its own controller and its own
 * authentication (`SoftphoneDirectoryController`), because FreeSWITCH cannot compute an
 * HMAC over a request body.
 */
@Controller('softphone/bridge')
@UseGuards(SoftphoneBridgeGuard)
export class SoftphoneBridgeController {
  constructor(
    private readonly cdr: SoftphoneCdrService,
    private readonly commands: SoftphoneBridgeService,
    private readonly recordings: SoftphoneRecordingsService,
    private readonly prisma: PrismaService,
  ) {}

  /** Batch ingest of normalised call events and CDRs. */
  @Post('events')
  @Throttle({ short: { limit: 120, ttl: 60_000 } })
  async events(@Body() body: { events?: BridgeEvent[]; status?: BridgeStatus }) {
    const events = Array.isArray(body?.events) ? body.events.slice(0, 200) : [];

    if (body?.status) {
      // Stored as an event row so the diagnostics page can read the media server's
      // own view without a second table and without a management port.
      await this.prisma.softphoneCallEvent
        .create({
          data: {
            eventType: 'BRIDGE_STATUS',
            providerCallId: null,
            dedupeKey: `bridge-status:${Date.now()}:${Math.random().toString(16).slice(2)}`,
            payload: body.status as unknown as Prisma.InputJsonValue,
          },
        })
        .catch(() => undefined);
    }

    const outcome = await this.cdr.ingest(events);
    return { ok: true, ...outcome };
  }

  /** Claims pending control commands (hangup, hold, dtmf, …). */
  @Get('commands')
  @Throttle({ short: { limit: 240, ttl: 60_000 } })
  async pendingCommands(@Query('limit') limit?: string) {
    const claimed = await this.commands.claim(limit ? Number(limit) : 20);
    return {
      commands: claimed.map((command) => ({
        id: command.id,
        kind: command.kind,
        providerCallId: command.providerCallId,
        payload: command.payload,
        attempts: command.attempts,
        expiresAt: command.expiresAt.toISOString(),
      })),
    };
  }

  @Post('commands/ack')
  @Throttle({ short: { limit: 240, ttl: 60_000 } })
  async ackCommand(
    @Body()
    body: {
      results?: Array<{ id: string; ok: boolean; result?: unknown; error?: string }>;
    },
  ) {
    const results = Array.isArray(body?.results) ? body.results.slice(0, 100) : [];
    for (const result of results) {
      if (!result?.id) continue;
      await this.commands.complete(result.id, {
        ok: result.ok === true,
        result: result.result,
        error: result.error,
      });
    }
    return { ok: true, recorded: results.length };
  }

  /**
   * A recording the bridge has uploaded and wants confirmed.
   *
   * The response's `verified` flag is the bridge's instruction about whether it may
   * delete the local spool file. It must be `true` **and** the row must now be
   * stored; anything else keeps the file.
   */
  @Post('recordings/confirm')
  async confirmRecording(
    @Body()
    body: {
      providerRecordingId?: string;
      providerCallId?: string | null;
      spoolPath?: string | null;
      sizeBytes?: number;
      durationSeconds?: number | null;
      channels?: number | null;
    },
  ) {
    if (!body?.providerRecordingId || typeof body.sizeBytes !== 'number') {
      return { verified: false, reason: 'invalid-request' };
    }
    return this.recordings.confirm({
      providerRecordingId: body.providerRecordingId,
      providerCallId: body.providerCallId ?? null,
      spoolPath: body.spoolPath ?? null,
      sizeBytes: body.sizeBytes,
      durationSeconds: body.durationSeconds ?? null,
      channels: body.channels ?? null,
    });
  }
}

export interface BridgeStatus {
  reachable?: boolean;
  version?: string | null;
  gatewayState?: string | null;
  registrations?: number | null;
  activeCalls?: number | null;
  turnReachable?: boolean | null;
}
