import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type {
  SoftphoneBootstrapDto,
  SoftphoneCallDto,
  SoftphoneCallPageDto,
  SoftphoneDeviceDto,
  SoftphoneDiagnosticsDto,
  SoftphoneDialCheckDto,
  SoftphoneOutboundPreparationDto,
  SoftphoneProviderStatusDto,
  SoftphoneRecordingDto,
  SoftphoneRegistrationDto,
  SoftphoneSettingsDto,
} from '@pstn-twilio/shared';
import { checkDestination } from '@pstn-twilio/shared';
import type { Request, Response } from 'express';
import { z } from 'zod';

import { JwtAuthGuard } from '../auth/jwt-auth.guard';

import { SoftphoneAccessGuard } from './softphone-access.guard';
import { SoftphoneCallsService } from './softphone-calls.service';
import { SoftphoneDevicesService } from './softphone-devices.service';
import { SoftphoneDiagnosticsService } from './softphone-diagnostics.service';
import { SoftphoneIntentsService } from './softphone-intents.service';
import { SoftphoneRecordingsService } from './softphone-recordings.service';

interface AuthedRequest extends Request {
  user?: { id?: string; email?: string; role?: string; experience?: string };
}

function userIdOf(request: AuthedRequest): string {
  const id = request.user?.id;
  if (!id) throw new ForbiddenException('Softphone access requires an authenticated session.');
  return id;
}

// ---------------------------------------------------------------------------
// Validation. Every input is parsed before it reaches a service.
// ---------------------------------------------------------------------------

const EnrollSchema = z.object({
  id: z.string().min(8).max(64),
  name: z.string().max(80).optional(),
  platform: z.string().max(40).optional(),
  userAgent: z.string().max(400).optional(),
});

const SettingsSchema = z
  .object({
    doNotDisturb: z.boolean().optional(),
    doNotDisturbUntil: z.string().datetime().nullable().optional(),
    voicemailEnabled: z.boolean().optional(),
    ringSeconds: z.number().int().min(5).max(60).optional(),
  })
  .refine((value) => Object.keys(value).length > 0, { message: 'Nothing to update.' });

const PrepareSchema = z.object({
  phoneNumberId: z.string().uuid(),
  destinationNumber: z.string().min(1).max(40),
  // The intent is bound to the device that asked for it, so a stolen intent id is
  // useless to a different device.
  deviceId: z.string().min(8).max(64),
  recordCall: z.boolean().optional(),
});

const TouchSchema = z.object({
  linkState: z
    .enum([
      'disabled',
      'idle',
      'connecting',
      'registering',
      'registered',
      'reconnecting',
      'auth-failed',
      'network-unavailable',
      'media-unavailable',
      'manual-reconnect-required',
    ])
    .optional(),
  name: z.string().max(80).optional(),
});

const DtmfSchema = z.object({ digits: z.string().min(1).max(32) });
const HoldSchema = z.object({ hold: z.boolean() });
const DialCheckSchema = z.object({ destination: z.string().max(40) });

/**
 * The softphone HTTP surface. All routes require a JWT **and** the
 * `softphoneAccess` capability; nothing here is public.
 */
@Controller('softphone')
@UseGuards(JwtAuthGuard, SoftphoneAccessGuard)
export class SoftphoneController {
  constructor(
    private readonly devices: SoftphoneDevicesService,
    private readonly intents: SoftphoneIntentsService,
    private readonly calls: SoftphoneCallsService,
    private readonly recordings: SoftphoneRecordingsService,
    private readonly diagnostics: SoftphoneDiagnosticsService,
  ) {}

  // --- bootstrap / settings / dial-check -----------------------------------

  @Get('bootstrap')
  async bootstrap(@Req() request: AuthedRequest): Promise<SoftphoneBootstrapDto> {
    return this.devices.bootstrap(userIdOf(request));
  }

  @Get('settings')
  async settings(@Req() request: AuthedRequest): Promise<SoftphoneSettingsDto> {
    return this.devices.getSettings(userIdOf(request));
  }

  @Patch('settings')
  async updateSettings(
    @Req() request: AuthedRequest,
    @Body() body: unknown,
  ): Promise<SoftphoneSettingsDto> {
    return this.devices.updateSettings(userIdOf(request), SettingsSchema.parse(body));
  }

  /**
   * Server-side destination check, so the dialer's inline verdict and the
   * authorization verdict can never disagree.
   */
  @Post('dial-check')
  @Throttle({ short: { limit: 60, ttl: 60_000 } })
  dialCheck(@Body() body: unknown): SoftphoneDialCheckDto {
    const { destination } = DialCheckSchema.parse(body);
    return checkDestination(destination);
  }

  // --- devices -------------------------------------------------------------

  @Get('devices')
  async listDevices(@Req() request: AuthedRequest): Promise<SoftphoneDeviceDto[]> {
    return this.devices.listDevices(userIdOf(request));
  }

  @Post('devices')
  @Throttle({ short: { limit: 20, ttl: 60_000 } })
  async enrollDevice(
    @Req() request: AuthedRequest,
    @Body() body: unknown,
  ): Promise<SoftphoneDeviceDto> {
    return this.devices.enrollDevice(userIdOf(request), EnrollSchema.parse(body));
  }

  /**
   * Mints a SIP credential. Returned **once**; the response is marked no-store and
   * never logged. Throttled because each call revokes the previous credential.
   */
  @Post('devices/:deviceId/credentials')
  @Throttle({ short: { limit: 10, ttl: 60_000 }, medium: { limit: 40, ttl: 900_000 } })
  async issueCredential(
    @Req() request: AuthedRequest,
    @Res({ passthrough: true }) response: Response,
    @Param('deviceId') deviceId: string,
  ): Promise<SoftphoneRegistrationDto> {
    const registration = await this.devices.issueCredential(userIdOf(request), deviceId);
    response.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    response.setHeader('Pragma', 'no-cache');
    return registration;
  }

  @Patch('devices/:deviceId')
  async touchDevice(
    @Req() request: AuthedRequest,
    @Param('deviceId') deviceId: string,
    @Body() body: unknown,
  ): Promise<{ ok: true }> {
    return this.devices.touchDevice(userIdOf(request), deviceId, TouchSchema.parse(body));
  }

  @Delete('devices/:deviceId')
  async revokeDevice(
    @Req() request: AuthedRequest,
    @Param('deviceId') deviceId: string,
  ): Promise<{ revoked: true }> {
    return this.devices.revokeDevice(userIdOf(request), deviceId);
  }

  // --- outbound authorization ---------------------------------------------

  @Post('calls/prepare')
  @Throttle({ short: { limit: 20, ttl: 60_000 } })
  async prepareOutbound(
    @Req() request: AuthedRequest,
    @Body() body: unknown,
  ): Promise<SoftphoneOutboundPreparationDto> {
    const parsed = PrepareSchema.parse(body);
    return this.intents.prepare(userIdOf(request), parsed.deviceId, {
      phoneNumberId: parsed.phoneNumberId,
      destinationNumber: parsed.destinationNumber,
      recordCall: parsed.recordCall,
    });
  }

  // --- calls ---------------------------------------------------------------

  @Get('calls')
  async listCalls(
    @Req() request: AuthedRequest,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
    @Query('direction') direction?: 'INBOUND' | 'OUTBOUND',
  ): Promise<SoftphoneCallPageDto> {
    return this.calls.list(userIdOf(request), {
      cursor,
      limit: limit ? Number(limit) : undefined,
      direction: direction === 'INBOUND' || direction === 'OUTBOUND' ? direction : undefined,
    });
  }

  @Get('calls/:callId')
  async getCall(
    @Req() request: AuthedRequest,
    @Param('callId') callId: string,
  ): Promise<SoftphoneCallDto> {
    return this.calls.get(userIdOf(request), callId);
  }

  @Post('calls/:callId/hangup')
  async hangup(@Req() request: AuthedRequest, @Param('callId') callId: string) {
    return this.calls.hangup(userIdOf(request), callId);
  }

  @Post('calls/:callId/hold')
  async hold(
    @Req() request: AuthedRequest,
    @Param('callId') callId: string,
    @Body() body: unknown,
  ) {
    const { hold } = HoldSchema.parse(body);
    return this.calls.hold(userIdOf(request), callId, hold);
  }

  @Post('calls/:callId/dtmf')
  @Throttle({ short: { limit: 40, ttl: 60_000 } })
  async dtmf(
    @Req() request: AuthedRequest,
    @Param('callId') callId: string,
    @Body() body: unknown,
  ) {
    const { digits } = DtmfSchema.parse(body);
    return this.calls.sendDtmf(userIdOf(request), callId, digits);
  }

  /** First-answer-wins: the database arbitrates, not the browser. */
  @Post('calls/:callId/claim')
  @Throttle({ short: { limit: 30, ttl: 60_000 } })
  async claim(
    @Req() request: AuthedRequest,
    @Param('callId') callId: string,
    @Body() body: unknown,
  ) {
    const parsed = z.object({ deviceId: z.string().min(8).max(64) }).parse(body);
    return this.calls.claimInbound(userIdOf(request), callId, parsed.deviceId);
  }

  @Post('calls/:callId/decline')
  async decline(
    @Req() request: AuthedRequest,
    @Param('callId') callId: string,
    @Body() body: unknown,
  ) {
    const parsed = z.object({ deviceId: z.string().min(8).max(64) }).parse(body);
    return this.calls.declineInbound(userIdOf(request), callId, parsed.deviceId);
  }

  // --- recordings ----------------------------------------------------------

  @Get('recordings')
  async listRecordings(@Req() request: AuthedRequest): Promise<SoftphoneRecordingDto[]> {
    return this.recordings.listForUser(userIdOf(request));
  }

  @Get('recordings/:recordingId/media')
  async recordingMedia(
    @Req() request: AuthedRequest,
    @Res() response: Response,
    @Param('recordingId') recordingId: string,
  ): Promise<void> {
    const media = await this.recordings.openForUser(userIdOf(request), recordingId);
    response.setHeader('Content-Type', media.contentType);
    // Never cacheable: a shared cache would let one user's audio reach another.
    response.setHeader('Cache-Control', 'private, no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    (media.stream as NodeJS.ReadableStream & { pipe: (r: Response) => void }).pipe(response);
  }

  @Post('recordings/:recordingId/heard')
  async markHeard(@Req() request: AuthedRequest, @Param('recordingId') recordingId: string) {
    return this.recordings.markHeard(userIdOf(request), recordingId);
  }

  // --- diagnostics ---------------------------------------------------------

  @Get('diagnostics')
  async diagnosticsReport(@Req() request: AuthedRequest): Promise<SoftphoneDiagnosticsDto> {
    userIdOf(request);
    return this.diagnostics.report();
  }

  @Get('provider-status')
  async providerStatus(@Req() request: AuthedRequest): Promise<SoftphoneProviderStatusDto> {
    userIdOf(request);
    return this.diagnostics.providerStatus();
  }
}
