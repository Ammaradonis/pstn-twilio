import {
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { checkSignalwireDestination } from '@pstn-twilio/shared';
import type { Request } from 'express';

import { PrismaService } from '../prisma/prisma.service';

import { SignalwireAdminService } from './signalwire-admin.service';
import { SignalwireCallsService } from './signalwire-calls.service';
import { SignalwireDevicesService } from './signalwire-devices.service';
import {
  signalwireClientIp,
  SignalwireOwnerGuard,
  SignalwireUser,
  SignalwireUserGuard,
} from './signalwire-guards';
import type { SignalwirePrincipal } from './signalwire-identity.service';
import { SignalwireIntentsService } from './signalwire-intents.service';
import { SignalwirePortalService } from './signalwire-portal.service';
import { SignalwireConfig } from './signalwire.config';
import {
  SignalwireAccessBodyDto,
  SignalwireBody,
  SignalwireCallerIdCreateDto,
  SignalwireCallerIdUpdateDto,
  SignalwireCallReportDto,
  SignalwireContactBodyDto,
  SignalwireDeviceRefDto,
  SignalwireDeviceReportDto,
  SignalwireDialCheckBodyDto,
  SignalwireEnrollDeviceDto,
  SignalwireNumberBodyDto,
  SignalwirePrepareCallDto,
  SignalwireSettingsUpdateDto,
  SignalwireSuppressionBodyDto,
} from './signalwire.dto';

/** Unauthenticated liveness for Fly. Reveals nothing about configuration. */
@Controller('signalwire')
export class SignalwireHealthController {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(SignalwireConfig) private readonly config: SignalwireConfig,
  ) {}

  @Get('health')
  async health(): Promise<{
    status: 'ok';
    provider: 'SIGNALWIRE';
    enabled: boolean;
    database: 'ok' | 'error';
  }> {
    let database: 'ok' | 'error' = 'ok';
    try {
      await this.prisma.$queryRaw`SELECT 1`;
    } catch {
      database = 'error';
    }
    return { status: 'ok', provider: 'SIGNALWIRE', enabled: this.config.env.enabled, database };
  }
}

/** Routes for a signed-in user holding the SignalWire grant. */
@Controller('signalwire')
@UseGuards(SignalwireUserGuard)
export class SignalwireController {
  constructor(
    @Inject(SignalwirePortalService) private readonly portal: SignalwirePortalService,
    @Inject(SignalwireDevicesService) private readonly devices: SignalwireDevicesService,
    @Inject(SignalwireIntentsService) private readonly intents: SignalwireIntentsService,
    @Inject(SignalwireCallsService) private readonly calls: SignalwireCallsService,
  ) {}

  @Get('bootstrap')
  bootstrap(@SignalwireUser() user: SignalwirePrincipal) {
    return this.portal.bootstrap(user);
  }

  // ---- devices ----------------------------------------------------------

  @Get('device/config')
  deviceConfig(@SignalwireUser() user: SignalwirePrincipal) {
    return this.devices.deviceConfig(user.id);
  }

  @Get('devices')
  listDevices(@SignalwireUser() user: SignalwirePrincipal) {
    return this.devices.list(user.id);
  }

  @Post('devices')
  @HttpCode(200)
  @Throttle({ short: { limit: 20, ttl: 60_000 } })
  enroll(
    @SignalwireUser() user: SignalwirePrincipal,
    @SignalwireBody(SignalwireEnrollDeviceDto) body: SignalwireEnrollDeviceDto,
  ) {
    return this.devices.enroll(user, body);
  }

  @Delete('devices/:id')
  revoke(@SignalwireUser() user: SignalwirePrincipal, @Param('id') id: string) {
    return this.devices.revoke(user, id);
  }

  @Post('device/credentials')
  @HttpCode(200)
  @Throttle({ short: { limit: 10, ttl: 60_000 } })
  credentials(
    @SignalwireUser() user: SignalwirePrincipal,
    @SignalwireBody(SignalwireDeviceRefDto) body: SignalwireDeviceRefDto,
    @Req() req: Request,
  ) {
    return this.devices.issueCredential(user, body.deviceId, signalwireClientIp(req));
  }

  @Post('device/report')
  @HttpCode(200)
  report(
    @SignalwireUser() user: SignalwirePrincipal,
    @SignalwireBody(SignalwireDeviceReportDto) body: SignalwireDeviceReportDto,
  ) {
    return this.devices.report(user, body.deviceId, {
      linkState: body.linkState,
      detail: body.detail,
    });
  }

  // ---- calls ------------------------------------------------------------

  /** Pure policy check, for the dial pad's inline feedback. Authorizes nothing. */
  @Post('dial-check')
  @HttpCode(200)
  dialCheck(@SignalwireBody(SignalwireDialCheckBodyDto) body: SignalwireDialCheckBodyDto) {
    return checkSignalwireDestination(body.destination);
  }

  @Post('calls/prepare')
  @HttpCode(200)
  @Throttle({ short: { limit: 20, ttl: 60_000 } })
  prepare(
    @SignalwireUser() user: SignalwirePrincipal,
    @SignalwireBody(SignalwirePrepareCallDto) body: SignalwirePrepareCallDto,
    @Req() req: Request,
  ) {
    return this.intents.prepare(user, body, signalwireClientIp(req));
  }

  @Post('calls/report')
  @HttpCode(200)
  @Throttle({ short: { limit: 240, ttl: 60_000 } })
  callReport(
    @SignalwireUser() user: SignalwirePrincipal,
    @SignalwireBody(SignalwireCallReportDto) body: SignalwireCallReportDto,
  ) {
    return this.calls.deviceReport(user, body);
  }

  @Get('calls')
  listCalls(
    @SignalwireUser() user: SignalwirePrincipal,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
    @Query('q') q?: string,
  ) {
    return this.calls.list(user.id, {
      cursor,
      limit: limit ? Number.parseInt(limit, 10) : undefined,
      q,
    });
  }

  @Get('calls/by-intent/:intentId')
  async callByIntent(
    @SignalwireUser() user: SignalwirePrincipal,
    @Param('intentId') intentId: string,
  ) {
    return { call: await this.calls.callForIntent(user.id, intentId) };
  }

  @Get('calls/:id')
  getCall(@SignalwireUser() user: SignalwirePrincipal, @Param('id') id: string) {
    return this.calls.get(user.id, id);
  }

  @Post('calls/:id/hangup')
  @HttpCode(200)
  hangup(@SignalwireUser() user: SignalwirePrincipal, @Param('id') id: string) {
    return this.calls.requestHangup(user, id);
  }

  // ---- recordings (none until approved) ----------------------------------

  @Get('recordings')
  recordings(@SignalwireUser() user: SignalwirePrincipal) {
    return this.portal.recordings(user.id);
  }

  @Get('recordings/:id/media')
  recordingMedia(): never {
    throw new NotFoundException(
      'Call recording is not enabled on the SignalWire platform, so there is no audio to play.',
    );
  }

  // ---- settings, lists ---------------------------------------------------

  @Get('settings')
  settings(@SignalwireUser() user: SignalwirePrincipal) {
    return this.portal.settings(user.id);
  }

  @Patch('settings')
  updateSettings(
    @SignalwireUser() user: SignalwirePrincipal,
    @SignalwireBody(SignalwireSettingsUpdateDto) body: SignalwireSettingsUpdateDto,
  ) {
    return this.portal.updateSettings(user, body);
  }

  @Get('blocked')
  blocked(@SignalwireUser() user: SignalwirePrincipal) {
    return this.portal.blocked(user.id);
  }

  @Post('blocked')
  @HttpCode(200)
  block(
    @SignalwireUser() user: SignalwirePrincipal,
    @SignalwireBody(SignalwireNumberBodyDto) body: SignalwireNumberBodyDto,
  ) {
    return this.portal.block(user, body.number);
  }

  @Post('blocked/remove')
  @HttpCode(200)
  unblock(
    @SignalwireUser() user: SignalwirePrincipal,
    @SignalwireBody(SignalwireNumberBodyDto) body: SignalwireNumberBodyDto,
  ) {
    return this.portal.unblock(user, body.number);
  }

  @Get('contacts')
  contacts(@SignalwireUser() user: SignalwirePrincipal, @Query('q') q?: string) {
    return this.portal.contacts(user.id, q);
  }

  @Post('contacts')
  @HttpCode(200)
  createContact(
    @SignalwireUser() user: SignalwirePrincipal,
    @SignalwireBody(SignalwireContactBodyDto) body: SignalwireContactBodyDto,
  ) {
    return this.portal.createContact(user, body);
  }

  @Put('contacts/:id')
  updateContact(
    @SignalwireUser() user: SignalwirePrincipal,
    @Param('id') id: string,
    @SignalwireBody(SignalwireContactBodyDto) body: SignalwireContactBodyDto,
  ) {
    return this.portal.updateContact(user, id, body);
  }

  @Delete('contacts/:id')
  deleteContact(@SignalwireUser() user: SignalwirePrincipal, @Param('id') id: string) {
    return this.portal.deleteContact(user, id);
  }

  @Get('diagnostics')
  diagnostics(@SignalwireUser() user: SignalwirePrincipal) {
    return this.portal.diagnostics(user);
  }
}

/** Owner-only administration. Read-only toward SignalWire itself. */
@Controller('signalwire/admin')
@UseGuards(SignalwireUserGuard, SignalwireOwnerGuard)
export class SignalwireAdminController {
  constructor(@Inject(SignalwireAdminService) private readonly admin: SignalwireAdminService) {}

  @Get('account-readiness')
  @Throttle({ short: { limit: 10, ttl: 60_000 } })
  accountReadiness(@Query('refresh') refresh?: string) {
    return this.admin.accountReadiness(refresh === '1');
  }

  @Get('caller-ids')
  callerIds() {
    return this.admin.callerIds();
  }

  @Post('caller-ids')
  @HttpCode(200)
  @Throttle({ short: { limit: 10, ttl: 60_000 } })
  createCallerId(
    @SignalwireUser() owner: SignalwirePrincipal,
    @SignalwireBody(SignalwireCallerIdCreateDto) body: SignalwireCallerIdCreateDto,
  ) {
    return this.admin.createCallerId(owner, body);
  }

  @Patch('caller-ids/:id')
  updateCallerId(
    @SignalwireUser() owner: SignalwirePrincipal,
    @Param('id') id: string,
    @SignalwireBody(SignalwireCallerIdUpdateDto) body: SignalwireCallerIdUpdateDto,
  ) {
    return this.admin.updateCallerId(owner, id, body);
  }

  @Post('caller-ids/:id/verify')
  @HttpCode(200)
  @Throttle({ short: { limit: 10, ttl: 60_000 } })
  reverify(@SignalwireUser() owner: SignalwirePrincipal, @Param('id') id: string) {
    return this.admin.reverifyCallerId(owner, id);
  }

  @Get('suppressions')
  suppressions() {
    return this.admin.suppressions();
  }

  @Post('suppressions')
  @HttpCode(200)
  suppress(
    @SignalwireUser() owner: SignalwirePrincipal,
    @SignalwireBody(SignalwireSuppressionBodyDto) body: SignalwireSuppressionBodyDto,
  ) {
    return this.admin.suppress(owner, body.number, body.reason);
  }

  @Post('suppressions/remove')
  @HttpCode(200)
  unsuppress(
    @SignalwireUser() owner: SignalwirePrincipal,
    @SignalwireBody(SignalwireNumberBodyDto) body: SignalwireNumberBodyDto,
  ) {
    return this.admin.unsuppress(owner, body.number);
  }

  @Get('access')
  access() {
    return this.admin.access();
  }

  @Put('access/:userId')
  setAccess(
    @SignalwireUser() owner: SignalwirePrincipal,
    @Param('userId') userId: string,
    @SignalwireBody(SignalwireAccessBodyDto) body: SignalwireAccessBodyDto,
  ) {
    return this.admin.setAccess(owner, userId, body.enabled, body.note);
  }
}
