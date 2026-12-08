import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Inject,
  Logger,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Prisma } from '@prisma/client';

import { PrismaService } from '../prisma/prisma.service';

import { SignalwireCallsService } from './signalwire-calls.service';
import { parseSignalwireCdr, unwrapSignalwireCdrBody } from './signalwire-cdr';
import { isSignalwireSipUsername } from './signalwire-crypto';
import { SignalwireDevicesService } from './signalwire-devices.service';
import {
  SIGNALWIRE_CONTEXT,
  signalwireDirectoryXml,
  signalwireEchoExtensionXml,
  signalwireNotFoundXml,
  signalwirePstnExtensionXml,
} from './signalwire-fs-xml';
import { SignalwireSwitchGuard } from './signalwire-guards';
import { SignalwireIntentsService } from './signalwire-intents.service';
import { SignalwireStatusService } from './signalwire-status.service';
import { SignalwireConfig } from './signalwire.config';

type Form = Record<string, string | undefined>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COMMAND_KINDS = new Set(['hangup', 'flush_registration', 'originate_echo']);

/**
 * Endpoints only the SignalWire FreeSWITCH host calls. Mounted at
 * `/api/signalwire/fs/*` on the SignalWire API process.
 *
 * mod_xml_curl rules learned on the BulkVS stack and applied here:
 *   - answer exactly HTTP 200 (`@HttpCode(200)`): mod_xml_curl rejects 201;
 *   - answer `<document type="freeswitch/xml">` with a `<section>` CHILD;
 *   - every failure is "not found" with 200, so FreeSWITCH falls back to its static
 *     config, which in this deployment refuses; a 5xx would turn a refusal into retries.
 */
@Controller('signalwire/fs')
@UseGuards(SignalwireSwitchGuard)
export class SignalwireSwitchController {
  private readonly logger = new Logger(SignalwireSwitchController.name);

  constructor(
    @Inject(SignalwireConfig) private readonly config: SignalwireConfig,
    @Inject(SignalwireDevicesService) private readonly devices: SignalwireDevicesService,
    @Inject(SignalwireIntentsService) private readonly intents: SignalwireIntentsService,
    @Inject(SignalwireCallsService) private readonly calls: SignalwireCallsService,
    @Inject(SignalwireStatusService) private readonly status: SignalwireStatusService,
    @Inject(PrismaService) private readonly prisma: PrismaService,
  ) {}

  @Post('directory')
  @HttpCode(200)
  @Header('Content-Type', 'text/xml; charset=utf-8')
  @Throttle({ short: { limit: 600, ttl: 60_000 } })
  async directory(@Body() body: Form): Promise<string> {
    try {
      if ((body?.['section'] ?? 'directory') !== 'directory') return signalwireNotFoundXml();
      const action = body?.['action'] ?? '';
      // Only digest authentication lookups are answered. A dial-string or
      // user_call lookup would widen what a device credential can reach.
      if (action && action !== 'sip_auth') return signalwireNotFoundXml();
      const username = body?.['user'] ?? body?.['sip_auth_username'] ?? '';
      const domain = body?.['domain'] ?? body?.['sip_auth_realm'] ?? '';
      if (!isSignalwireSipUsername(username)) return signalwireNotFoundXml();
      const user = await this.devices.findDirectoryUser(username, domain);
      if (!user) {
        await this.status.mark(
          'directory',
          'warn',
          'Last lookup refused (unknown, expired or revoked credential).',
        );
        return signalwireNotFoundXml();
      }
      const xml = signalwireDirectoryXml(user);
      if (!xml) return signalwireNotFoundXml();
      await this.status.mark(
        'directory',
        'pass',
        'Last lookup answered a valid device credential.',
      );
      return xml;
    } catch (error) {
      this.logger.warn(
        `Directory lookup failed closed: ${error instanceof Error ? error.message : 'unknown'}`,
      );
      await this.status.mark('directory', 'fail', 'Last lookup failed inside the API (refused).');
      return signalwireNotFoundXml();
    }
  }

  @Post('dialplan')
  @HttpCode(200)
  @Header('Content-Type', 'text/xml; charset=utf-8')
  @Throttle({ short: { limit: 300, ttl: 60_000 } })
  async dialplan(@Body() body: Form): Promise<string> {
    try {
      if (body?.['section'] !== 'dialplan') return signalwireNotFoundXml();
      const context = body['Hunt-Context'] ?? body['Caller-Context'] ?? '';
      if (context !== SIGNALWIRE_CONTEXT) return signalwireNotFoundXml();
      const decision = await this.intents.authorizeSwitchCall({
        intentId: body['variable_sip_h_X-SW-Intent'] ?? '',
        sipUsername: body['variable_sip_auth_username'] ?? '',
        destination: body['Hunt-Destination-Number'] ?? body['Caller-Destination-Number'] ?? '',
        fsCallUuid: body['Unique-ID'] ?? body['variable_uuid'] ?? '',
      });
      if (!decision.ok) return signalwireNotFoundXml();
      const xml =
        decision.kind === 'echo'
          ? signalwireEchoExtensionXml({
              callId: decision.callId,
              intentId: decision.intentId,
              deviceId: decision.deviceId,
              extension: this.config.env.echoExtension,
            })
          : signalwirePstnExtensionXml({
              callId: decision.callId,
              intentId: decision.intentId,
              deviceId: decision.deviceId,
              destinationE164: decision.destinationE164 ?? '',
              callerIdE164: decision.callerIdE164 ?? '',
              gatewayName: decision.gatewayName ?? '',
              maxCallSeconds: decision.maxCallSeconds,
            });
      if (!xml) {
        this.logger.error(
          'An authorized call had a value that failed the XML safety check; refused.',
        );
        return signalwireNotFoundXml();
      }
      await this.calls.transition(decision.callId, 'INITIATED', 'FREESWITCH');
      return xml;
    } catch (error) {
      this.logger.warn(
        `Dialplan lookup failed closed: ${error instanceof Error ? error.message : 'unknown'}`,
      );
      await this.status.mark('dialplan', 'fail', 'Last lookup failed inside the API (refused).');
      return signalwireNotFoundXml();
    }
  }

  /**
   * `mod_json_cdr` delivery. Answers 200 for a duplicate (so the module stops retrying)
   * and for a record about a call this API never authorized (kept for diagnostics).
   * Answers 400 only for a body that is not a CDR at all, which the module keeps in its
   * error directory for an operator.
   */
  @Post('cdr')
  @HttpCode(200)
  @Throttle({ short: { limit: 600, ttl: 60_000 } })
  async cdr(@Body() body: unknown): Promise<{ ok: true; duplicate: boolean; applied: boolean }> {
    const parsed = parseSignalwireCdr(body);
    const raw = unwrapSignalwireCdrBody(body);
    if (!parsed || !raw) throw new BadRequestException('Not a FreeSWITCH JSON CDR.');
    const result = await this.calls.applyCdr(parsed, raw);
    return { ok: true, duplicate: result.duplicate, applied: result.applied };
  }

  /** The host agent claims pending commands. Each is claimed at most once. */
  @Get('commands')
  @Throttle({ short: { limit: 120, ttl: 60_000 } })
  async claimCommands(@Query('limit') limitRaw?: string) {
    const limit = Math.min(20, Math.max(1, Number.parseInt(limitRaw ?? '10', 10) || 10));
    const now = new Date();
    await this.prisma.signalwireFsCommand.updateMany({
      where: { status: { in: ['PENDING', 'CLAIMED'] }, expiresAt: { lte: now } },
      data: { status: 'EXPIRED' },
    });
    const pending = await this.prisma.signalwireFsCommand.findMany({
      where: { status: 'PENDING', expiresAt: { gt: now } },
      orderBy: { createdAt: 'asc' },
      take: limit,
    });
    const claimed = [];
    for (const command of pending) {
      const won = await this.prisma.signalwireFsCommand.updateMany({
        where: { id: command.id, status: 'PENDING' },
        data: { status: 'CLAIMED', claimedAt: now, attempts: { increment: 1 } },
      });
      if (won.count === 1 && COMMAND_KINDS.has(command.kind)) {
        claimed.push({
          id: command.id,
          kind: command.kind,
          payload: command.payload,
          expiresAt: command.expiresAt,
        });
      }
    }
    await this.status.mark('agent', 'pass', 'Host agent polled for commands.');
    return { commands: claimed };
  }

  @Post('commands/:id/result')
  @HttpCode(200)
  async commandResult(
    @Param('id') id: string,
    @Body() body: { ok?: boolean; error?: string; result?: Record<string, unknown> },
  ): Promise<{ ok: true }> {
    if (!UUID.test(id)) throw new BadRequestException('Unknown command.');
    await this.prisma.signalwireFsCommand.updateMany({
      where: { id, status: 'CLAIMED' },
      data: {
        status: body?.ok ? 'DONE' : 'FAILED',
        completedAt: new Date(),
        error: body?.ok ? null : String(body?.error ?? 'unknown').slice(0, 300),
        result: (body?.result ?? undefined) as Prisma.InputJsonValue | undefined,
      },
    });
    return { ok: true };
  }

  /**
   * Heartbeat from the host agent: what `sofia status` and `sofia status gateway` really
   * say. This is the only source for gateway health; a config file or a running process
   * is not evidence that the gateway works.
   */
  @Post('heartbeat')
  @HttpCode(200)
  @Throttle({ short: { limit: 120, ttl: 60_000 } })
  async heartbeat(
    @Body()
    body: {
      version?: string;
      registrations?: number;
      activeCalls?: number;
      profiles?: { name: string; state: string }[];
      gateways?: { name: string; state: string; status: string; pingMs?: number | null }[];
      certificateExpiresAt?: string | null;
    },
  ): Promise<{ ok: true }> {
    const gateways = Array.isArray(body?.gateways) ? body.gateways.slice(0, 10) : [];
    const profiles = Array.isArray(body?.profiles) ? body.profiles.slice(0, 10) : [];
    await this.status.mark('agent', 'pass', 'Host agent heartbeat received.', {
      version: String(body?.version ?? '').slice(0, 40),
      registrations: Number(body?.registrations ?? 0),
      activeCalls: Number(body?.activeCalls ?? 0),
      certificateExpiresAt: body?.certificateExpiresAt ?? null,
    });
    for (const profile of profiles) {
      const name = String(profile.name)
        .replace(/[^a-z0-9_-]/gi, '')
        .slice(0, 40);
      const running = /^RUNNING/i.test(String(profile.state));
      await this.status.mark(
        `profile:${name}`,
        running ? 'pass' : 'fail',
        `sofia reports ${String(profile.state).slice(0, 40)}`,
      );
    }
    for (const gateway of gateways) {
      const name = String(gateway.name)
        .replace(/[^a-z0-9_-]/gi, '')
        .slice(0, 40);
      const state = String(gateway.state).toUpperCase();
      const up = String(gateway.status).toUpperCase() === 'UP';
      // REGED + UP is the strongest signal sofia offers short of a call; NOREG/TRYING
      // or DOWN is reported as such, never rounded up to healthy.
      const verdict = state === 'REGED' && up ? 'pass' : up ? 'warn' : 'fail';
      await this.status.mark(
        `gateway:${name}`,
        verdict,
        `sofia gateway state ${state.slice(0, 20)}, status ${up ? 'UP' : 'DOWN'}`,
        {
          pingMs: typeof gateway.pingMs === 'number' ? gateway.pingMs : null,
        },
      );
    }
    return { ok: true };
  }
}
