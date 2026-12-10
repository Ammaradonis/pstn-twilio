import { Module } from '@nestjs/common';

import { JobsController, JobsRunnerController } from './jobs.controller';
import { JobsService } from './jobs.service';

/** Where the PC's background jobs run (PC or the FreeSWITCH server). State lives in app_settings. */
@Module({
  controllers: [JobsController, JobsRunnerController],
  providers: [JobsService],
})
export class JobsModule {}
