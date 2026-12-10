import { Body, Controller, Get, HttpCode, Param, Post, Put, Req, UseGuards } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { UserRole } from '@prisma/client';
import type { JobsDto, JobLeaseResultDto } from '@pstn-twilio/shared';
import type { Request } from 'express';
import { z } from 'zod';

import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { ZodValidationPipe } from '../common/zod.pipe';
import { FinderWorkerGuard } from '../sheets/sheets.controller';

import { JobsService } from './jobs.service';

type AuthedRequest = Request & { user: { id: string } };

const host = z.enum(['pc', 'server']);
const state = z.enum(['running', 'standing-by', 'waiting', 'stopped', 'error']);

const placementSchema = z.object({ runOn: host });
const leaseSchema = z.object({
  host,
  state,
  detail: z.string().max(2000).nullish(),
  memAvailableMb: z.number().nonnegative().max(10_000_000).optional(),
  memTotalMb: z.number().nonnegative().max(10_000_000).optional(),
});
const releaseSchema = z.object({ host, state, detail: z.string().max(2000).nullish() });

/** The Jobs dashboard: the owner's PC jobs, and the switch that moves one to the server. */
@Controller('jobs')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.OWNER)
export class JobsController {
  constructor(private readonly jobs: JobsService) {}

  @Get()
  list(): Promise<JobsDto> {
    return this.jobs.list();
  }

  @Put(':job/placement')
  place(
    @Req() req: AuthedRequest,
    @Param('job') job: string,
    @Body(new ZodValidationPipe(placementSchema)) body: z.infer<typeof placementSchema>,
  ): Promise<JobsDto> {
    return this.jobs.setPlacement(req.user.id, job, body.runOn);
  }
}

/**
 * The runners on the PC and on the server: they hold the email finder worker's
 * token, and ask here before they start, keep or stop a job.
 */
@Controller('jobs/runner')
@UseGuards(FinderWorkerGuard)
@SkipThrottle()
export class JobsRunnerController {
  constructor(private readonly jobs: JobsService) {}

  @Post(':job/lease')
  @HttpCode(200)
  lease(
    @Param('job') job: string,
    @Body(new ZodValidationPipe(leaseSchema)) body: z.infer<typeof leaseSchema>,
  ): Promise<JobLeaseResultDto> {
    return this.jobs.lease(job, body);
  }

  @Post(':job/release')
  @HttpCode(200)
  release(
    @Param('job') job: string,
    @Body(new ZodValidationPipe(releaseSchema)) body: z.infer<typeof releaseSchema>,
  ): Promise<{ released: boolean }> {
    return this.jobs.release(job, body);
  }
}
