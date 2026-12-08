import { Body, ValidationPipe } from '@nestjs/common';
import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

/** Request bodies of the SignalWire API. Every field is bounded; nothing is passed through. */

export class SignalwireEnrollDeviceDto {
  @IsUUID()
  id!: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  platform?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  userAgent?: string;
}

export class SignalwireDeviceRefDto {
  @IsUUID()
  deviceId!: string;
}

export class SignalwireDeviceReportDto {
  @IsUUID()
  deviceId!: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  linkState?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  detail?: string;
}

export class SignalwireDialCheckBodyDto {
  @IsString()
  @MaxLength(60)
  destination!: string;
}

export class SignalwirePrepareCallDto {
  @IsUUID()
  deviceId!: string;

  @IsOptional()
  @IsIn(['pstn', 'echo'])
  kind?: 'pstn' | 'echo';

  @IsOptional()
  @IsString()
  @MaxLength(60)
  destination?: string;

  @IsOptional()
  @IsUUID()
  callerIdId?: string;
}

export class SignalwireMediaSummaryDto {
  @IsOptional() @IsString() @MaxLength(30) iceState?: string | null;
  @IsOptional() @IsString() @MaxLength(30) dtlsState?: string | null;
  @IsOptional() @IsString() @MaxLength(30) selectedCandidateType?: string | null;
  @IsOptional() @IsString() @MaxLength(10) selectedProtocol?: string | null;
  @IsOptional() @IsString() @MaxLength(30) codec?: string | null;
  @IsOptional() @IsNumber() packetsSent?: number | null;
  @IsOptional() @IsNumber() packetsReceived?: number | null;
  @IsOptional() @IsNumber() packetsLost?: number | null;
  @IsOptional() @IsNumber() jitterMs?: number | null;
  @IsOptional() @IsNumber() roundTripMs?: number | null;
  // Audio presence per direction (RMS level 0–1, seconds); levels only, never audio.
  @IsOptional() @IsNumber() @Min(0) @Max(1) audioInLevel?: number | null;
  @IsOptional() @IsNumber() @Min(0) @Max(86_400) audioInSeconds?: number | null;
  @IsOptional() @IsNumber() @Min(0) @Max(1) audioOutLevel?: number | null;
  @IsOptional() @IsNumber() @Min(0) @Max(86_400) audioOutSeconds?: number | null;
  @IsOptional() @IsNumber() @Min(0) @Max(100) concealedPercent?: number | null;
}

export class SignalwireCallReportDto {
  @IsUUID()
  intentId!: string;

  @IsUUID()
  deviceId!: string;

  @IsIn([
    'invite_sent',
    'ringing',
    'early_media',
    'answered',
    'hold',
    'unhold',
    'dtmf',
    'ended',
    'failed',
    'media_stats',
  ])
  event!:
    | 'invite_sent'
    | 'ringing'
    | 'early_media'
    | 'answered'
    | 'hold'
    | 'unhold'
    | 'dtmf'
    | 'ended'
    | 'failed'
    | 'media_stats';

  @IsOptional()
  @IsInt()
  @Min(100)
  @Max(699)
  sipCode?: number;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  reason?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(10_000)
  seq?: number;

  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => SignalwireMediaSummaryDto)
  media?: SignalwireMediaSummaryDto;
}

export class SignalwireSettingsUpdateDto {
  @IsOptional()
  @IsBoolean()
  doNotDisturb?: boolean;

  @IsOptional()
  @IsInt()
  @Min(10)
  @Max(60)
  ringSeconds?: number;

  @IsOptional()
  @IsUUID()
  defaultCallerIdId?: string | null;

  /** Accepted only as `false`: see SignalwirePortalService.updateSettings. */
  @IsOptional()
  @IsBoolean()
  recordingEnabled?: boolean;

  @IsOptional()
  @IsBoolean()
  voicemailEnabled?: boolean;
}

export class SignalwireNumberBodyDto {
  @IsString()
  @MaxLength(40)
  number!: string;
}

export class SignalwireContactBodyDto {
  @IsString()
  @MinLength(1)
  @MaxLength(80)
  name!: string;

  @IsString()
  @MaxLength(40)
  number!: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}

export class SignalwireSuppressionBodyDto {
  @IsString()
  @MaxLength(40)
  number!: string;

  @IsString()
  @MinLength(2)
  @MaxLength(120)
  reason!: string;
}

export class SignalwireCallerIdCreateDto {
  @IsString()
  @MaxLength(20)
  e164!: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  label?: string;

  /** The user this caller ID belongs to. Defaults to the owner creating it. */
  @IsOptional()
  @IsUUID()
  userId?: string;

  /**
   * The FreeSWITCH gateway (on the SignalWire host) whose SignalWire SIP credential
   * sends as this number. Must already exist on the host; the API cannot create it.
   */
  @IsOptional()
  @Matches(/^sw_[a-z0-9_]{1,40}$/)
  gatewayName?: string;
}

export class SignalwireCallerIdUpdateDto {
  @IsOptional()
  @IsString()
  @MaxLength(60)
  label?: string;

  @IsOptional()
  @IsBoolean()
  active?: boolean;

  @IsOptional()
  @Matches(/^sw_[a-z0-9_]{1,40}$/)
  gatewayName?: string;
}

export class SignalwireAccessBodyDto {
  @IsBoolean()
  enabled!: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  note?: string;
}

/**
 * `@Body()` with the DTO class pinned explicitly. The global ValidationPipe relies on
 * emitted decorator metadata to know a parameter's class; pinning it here means unknown
 * fields are rejected and values are validated even if that metadata is ever missing
 * (for example under a different transpiler), instead of silently passing through.
 */
export function SignalwireBody(dto: new () => object): ParameterDecorator {
  return Body(
    new ValidationPipe({
      expectedType: dto,
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
}
