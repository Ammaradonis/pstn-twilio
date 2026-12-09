import { Module } from '@nestjs/common';

import { CostsController } from './costs.controller';
import { CostsService } from './costs.service';

/** What each softphone costs, read from the carriers' billing APIs. Holds no data of its own. */
@Module({
  controllers: [CostsController],
  providers: [CostsService],
})
export class CostsModule {}
