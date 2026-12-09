import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { UserRole } from '@prisma/client';
import type {
  PstnCallPageDto,
  PstnConversationDto,
  PstnHealthDto,
  PstnMessageDto,
  PstnMessagePageDto,
  PstnNumberDto,
  PstnNumberSyncResultDto,
  PstnRegistrationDto,
  PstnSendMessageInput,
} from '@pstn-twilio/shared';
import type { Request, Response } from 'express';

import { JwtAuthGuard } from '../../auth/jwt-auth.guard';
import { PrismaService } from '../../prisma/prisma.service';
import { PstnCallsService } from '../pstn-calls.service';
import { PstnMessagesService } from '../pstn-messages.service';
import { PstnNumbersService } from '../pstn-numbers.service';
import { PstnRecordingsService, PstnRegistrationService } from '../pstn-registration.service';
import type { PstnRecordingRow } from '../pstn-registration.service';
import { PstnWebhookEventsService } from '../pstn-webhook-events.service';

import { VoipmsService } from './voipms.service';

/**
 * The VoIP.ms API namespace.
 *
 * Every route is JWT-authenticated and every query is scoped by `provider` inside
 * the service, so this namespace cannot read or act on a Telnyx record. The portal
 * talks only to these paths.
 *
 * There is deliberately **no originate endpoint**. An outbound call is prepared here
 * (`POST calls/prepare`) and then placed by the browser over SIP; FreeSWITCH asks the
 * dialplan binding whether that INVITE may reach the carrier. A server-side
 * originate would be an unrestricted call-control surface behind a single JWT.
 */

const PROVIDER = 'VOIPMS' as const;

type ActorRequest = Request & { user: { id: string; email: string; role: UserRole } };

function actorFromRequest(req: ActorRequest) {
  return {
    userId: req.user.id,
    role: req.user.role,
    ipAddress: req.ip,
    userAgent: req.headers['user-agent'],
  };
}

@Controller('voipms')
@UseGuards(JwtAuthGuard)
export class VoipmsController {
  constructor(
    private readonly service: VoipmsService,
    private readonly numbers: PstnNumbersService,
    private readonly calls: PstnCallsService,
    private readonly messages: PstnMessagesService,
    private readonly recordings: PstnRecordingsService,
    private readonly registration: PstnRegistrationService,
    private readonly webhooks: PstnWebhookEventsService,
    private readonly prisma: PrismaService,
  ) {}

  // -------------------------------------------------------------------- health

  @Get('health')
  health(): Promise<PstnHealthDto> {
    return this.service.health();
  }

  @Get('diagnostics')
  async diagnostics(@Req() req: ActorRequest) {
    const [health, webhookEvents, config, devices] = await Promise.all([
      this.service.health(),
      this.webhooks.recent(PROVIDER),
      Promise.resolve(this.service.describeConfig()),
      this.prisma.softphoneDevice.count({
        where: { userId: req.user.id, revokedAt: null },
      }),
    ]);
    return { provider: PROVIDER, health, config, webhookEvents, devices };
  }

  /** Everything the portal shell needs in one round trip. */
  @Get('bootstrap')
  async bootstrap(@Req() req: ActorRequest) {
    const actor = actorFromRequest(req);
    const [numbers, callPage, unread, devices, health] = await Promise.all([
      this.numbers.list(actor.userId, PROVIDER),
      this.calls.list(actor.userId, PROVIDER, { limit: 10 }),
      this.messages.unreadCount(actor.userId, PROVIDER),
      this.prisma.softphoneDevice.findMany({
        where: { userId: actor.userId, revokedAt: null },
        orderBy: { lastSeenAt: 'desc' },
        select: { id: true, name: true, platform: true, linkState: true, lastSeenAt: true },
      }),
      this.service.health(),
    ]);
    return {
      provider: PROVIDER,
      numbers,
      recentCalls: callPage.items,
      unreadMessages: unread,
      devices: devices.map((device) => ({
        ...device,
        lastSeenAt: device.lastSeenAt.toISOString(),
      })),
      health,
    };
  }

  // ------------------------------------------------------------------- numbers

  @Get('numbers')
  listNumbers(@Req() req: ActorRequest): Promise<PstnNumberDto[]> {
    return this.numbers.list(actorFromRequest(req).userId, PROVIDER);
  }

  @Post('numbers/sync')
  @HttpCode(200)
  syncNumbers(@Req() req: ActorRequest): Promise<PstnNumberSyncResultDto> {
    const actor = actorFromRequest(req);
    return this.service.syncNumbers(actor.userId, actor);
  }

  @Get('numbers/:numberId')
  getNumber(@Req() req: ActorRequest, @Param('numberId') numberId: string): Promise<PstnNumberDto> {
    return this.numbers.get(actorFromRequest(req).userId, PROVIDER, numberId);
  }

  @Patch('numbers/:numberId')
  async updateNumber(
    @Req() req: ActorRequest,
    @Param('numberId') numberId: string,
    @Body()
    body: { inboundEnabled?: boolean; outboundEnabled?: boolean; friendlyName?: string | null },
  ): Promise<PstnNumberDto> {
    const actor = actorFromRequest(req);
    await this.numbers.require(actor.userId, PROVIDER, numberId);
    const row = await this.prisma.softphoneNumber.update({
      where: { id: numberId },
      data: {
        ...(typeof body.inboundEnabled === 'boolean'
          ? { inboundEnabled: body.inboundEnabled }
          : {}),
        ...(typeof body.outboundEnabled === 'boolean'
          ? { outboundEnabled: body.outboundEnabled }
          : {}),
        ...(body.friendlyName !== undefined ? { friendlyName: body.friendlyName } : {}),
      },
    });
    return this.numbers.get(actor.userId, PROVIDER, row.id);
  }

  // --------------------------------------------------------------------- calls

  @Get('calls')
  listCalls(
    @Req() req: ActorRequest,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
    @Query('direction') direction?: 'INBOUND' | 'OUTBOUND',
  ): Promise<PstnCallPageDto> {
    return this.calls.list(actorFromRequest(req).userId, PROVIDER, {
      cursor,
      limit: limit ? Number(limit) : undefined,
      direction,
    });
  }

  @Get('calls/:callId')
  getCall(@Req() req: ActorRequest, @Param('callId') callId: string) {
    return this.calls.get(actorFromRequest(req).userId, PROVIDER, callId);
  }

  @Post('calls/prepare')
  @HttpCode(200)
  prepareCall(
    @Req() req: ActorRequest,
    @Body()
    body: {
      phoneNumberId: string;
      destinationNumber: string;
      deviceId: string;
      recordCall?: boolean;
    },
  ) {
    const actor = actorFromRequest(req);
    return this.calls.prepare(actor.userId, PROVIDER, body.deviceId, {
      phoneNumberId: body.phoneNumberId,
      destinationNumber: body.destinationNumber,
      recordCall: body.recordCall,
    });
  }

  @Post('calls/:callId/hangup')
  @HttpCode(200)
  hangup(@Req() req: ActorRequest, @Param('callId') callId: string) {
    return this.calls.hangup(actorFromRequest(req).userId, PROVIDER, callId);
  }

  @Post('calls/:callId/hold')
  @HttpCode(200)
  hold(@Req() req: ActorRequest, @Param('callId') callId: string) {
    return this.calls.hold(actorFromRequest(req).userId, PROVIDER, callId, true);
  }

  @Post('calls/:callId/resume')
  @HttpCode(200)
  resume(@Req() req: ActorRequest, @Param('callId') callId: string) {
    return this.calls.hold(actorFromRequest(req).userId, PROVIDER, callId, false);
  }

  @Post('calls/:callId/dtmf')
  @HttpCode(200)
  dtmf(
    @Req() req: ActorRequest,
    @Param('callId') callId: string,
    @Body() body: { digits: string },
  ) {
    return this.calls.sendDtmf(actorFromRequest(req).userId, PROVIDER, callId, body.digits);
  }

  @Post('calls/:callId/claim')
  @HttpCode(200)
  claim(
    @Req() req: ActorRequest,
    @Param('callId') callId: string,
    @Body() body: { deviceId: string },
  ) {
    return this.calls.claim(actorFromRequest(req).userId, PROVIDER, callId, body.deviceId);
  }

  @Post('calls/:callId/decline')
  @HttpCode(200)
  decline(
    @Req() req: ActorRequest,
    @Param('callId') callId: string,
    @Body() body: { deviceId: string },
  ) {
    return this.calls.decline(actorFromRequest(req).userId, PROVIDER, callId, body.deviceId);
  }

  // ------------------------------------------------------------------ messages

  @Get('messages')
  listMessages(
    @Req() req: ActorRequest,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
  ): Promise<PstnMessagePageDto> {
    return this.messages.list(actorFromRequest(req).userId, PROVIDER, {
      cursor,
      limit: limit ? Number(limit) : undefined,
    });
  }

  @Post('messages')
  @HttpCode(201)
  sendMessage(
    @Req() req: ActorRequest,
    @Body() body: PstnSendMessageInput,
  ): Promise<PstnMessageDto> {
    return this.service.sendMessage(actorFromRequest(req).userId, body);
  }

  @Get('conversations')
  conversations(@Req() req: ActorRequest): Promise<PstnConversationDto[]> {
    return this.messages.conversations(actorFromRequest(req).userId, PROVIDER);
  }

  @Get('conversations/:key')
  thread(@Req() req: ActorRequest, @Param('key') key: string): Promise<PstnMessageDto[]> {
    return this.messages.thread(actorFromRequest(req).userId, PROVIDER, decodeURIComponent(key));
  }

  @Post('conversations/:key/read')
  @HttpCode(200)
  markRead(@Req() req: ActorRequest, @Param('key') key: string) {
    return this.messages.markRead(actorFromRequest(req).userId, PROVIDER, decodeURIComponent(key));
  }

  // ---------------------------------------------------------------- recordings

  @Get('recordings')
  listRecordings(@Req() req: ActorRequest): Promise<PstnRecordingRow[]> {
    return this.recordings.list(actorFromRequest(req).userId, PROVIDER);
  }

  @Get('recordings/:recordingId/media')
  async media(
    @Req() req: ActorRequest,
    @Res() res: Response,
    @Param('recordingId') recordingId: string,
  ): Promise<void> {
    const media = await this.recordings.open(actorFromRequest(req).userId, PROVIDER, recordingId);
    res.setHeader('Content-Type', media.contentType);
    res.setHeader('Content-Disposition', `inline; filename="${media.filename}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    media.stream.pipe(res);
  }

  // --------------------------------------------------------------- registration

  @Post('device/credentials')
  @HttpCode(200)
  mintCredential(
    @Req() req: ActorRequest,
    @Body() body: { deviceId: string; name?: string; platform?: string },
  ): Promise<PstnRegistrationDto> {
    const actor = actorFromRequest(req);
    return this.registration.ensureAndMint(
      actor.userId,
      PROVIDER,
      body.deviceId,
      body.name,
      body.platform,
    );
  }
}
