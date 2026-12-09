import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import type { CostLiveDto, MathHouseDto } from '@pstn-twilio/shared';

import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';

import { CostsService } from './costs.service';

/** Only an E.164 number is passed on to a carrier's pricing API. */
function e164(value?: string): string | undefined {
  const v = (value ?? '').trim();
  return /^\+\d{6,15}$/.test(v) ? v : undefined;
}

/** Balances and spending: for the people who pay the bills. */
@Controller('costs')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.OWNER, UserRole.ADMIN)
export class CostsController {
  constructor(private readonly costs: CostsService) {}

  /** The Dial page's cost panel: balance, the last charge and the rate of the number being called. */
  @Get(':softphone/live')
  live(
    @Param('softphone') softphone: string,
    @Query('to') to?: string,
    @Query('from') from?: string,
  ): Promise<CostLiveDto> {
    return this.costs.live(CostsService.parse(softphone), e164(to), e164(from));
  }

  /** The last 30 days as simple math. `refresh=1` skips the 5-minute cache. */
  @Get(':softphone/math-house')
  mathHouse(
    @Param('softphone') softphone: string,
    @Query('refresh') refresh?: string,
  ): Promise<MathHouseDto> {
    return this.costs.mathHouse(
      CostsService.parse(softphone),
      refresh === '1' || refresh === 'true',
    );
  }
}
