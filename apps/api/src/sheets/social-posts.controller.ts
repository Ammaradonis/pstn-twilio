import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Post,
  UseGuards,
} from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { z } from 'zod';

import { FinderWorkerGuard } from './sheets.controller';
import { SocialPostsService, type SocialPostResult } from './social-posts.service';

const resultSchema = z.discriminatedUnion('outcome', [
  z.object({ id: z.string().uuid(), outcome: z.literal('found'), post: z.record(z.unknown()) }),
  z.object({
    id: z.string().uuid(),
    outcome: z.literal('none'),
    reason: z.string().min(1).max(300),
  }),
  z.object({
    id: z.string().uuid(),
    outcome: z.literal('retry'),
    reason: z.string().min(1).max(300),
    retryAfterS: z.number().int().min(60).max(86_400).optional(),
  }),
]);

/** The email-finder worker on the user's PC reads the posts on the Galaxy A20e. */
@Controller('social-posts/worker')
@UseGuards(FinderWorkerGuard)
@SkipThrottle()
export class SocialPostsWorkerController {
  constructor(private readonly posts: SocialPostsService) {}

  @Post('claim')
  @HttpCode(200)
  claim(@Body() body: { max?: number }) {
    return this.posts.claim(Number(body?.max) || 3);
  }

  @Post('results')
  @HttpCode(200)
  results(@Body() body: unknown) {
    const parsed = z.object({ results: z.array(resultSchema).min(1).max(20) }).safeParse(body);
    if (!parsed.success) {
      const issues = parsed.error.issues
        .slice(0, 3)
        .map((i) => `${i.path.join('.')}: ${i.message}`)
        .join('; ');
      throw new BadRequestException(`Invalid post results (${issues}).`);
    }
    return this.posts.results(parsed.data.results as SocialPostResult[]);
  }

  @Get('summary')
  summary() {
    return this.posts.summary();
  }
}
