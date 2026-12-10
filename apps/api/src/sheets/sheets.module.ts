import { Module } from '@nestjs/common';

import { ContactFormService } from './contact-form.service';
import { CvService } from './cv.service';
import { EmailFinderService } from './email-finder.service';
import { EmailSuppressionService } from './email-suppression.service';
import { FbGroupsController, FbGroupsWorkerController } from './fb-groups.controller';
import { FbGroupsService } from './fb-groups.service';
import { FollowUpRenderer } from './follow-up-renderer.service';
import { GmailService } from './gmail.service';
import { MetaAdOutreachService } from './meta-ad-outreach.service';
import { MetaAdsController, MetaAdsWorkerController } from './meta-ads.controller';
import { MetaAdsService } from './meta-ads.service';
import { SheetsFollowUpService } from './sheets-follow-up.service';
import { SheetsTimezoneService } from './sheets-timezone.service';
import { SheetsConfig } from './sheets.config';
import {
  EmailFinderController,
  EmailFinderWorkerController,
  FinderWorkerGuard,
  GoogleSheetsOAuthController,
  SheetsController,
} from './sheets.controller';
import { SheetsService } from './sheets.service';
import { SocialPostsWorkerController } from './social-posts.controller';
import { SocialPostsService } from './social-posts.service';
import { WhatsAppController, WhatsAppWorkerController } from './whatsapp.controller';
import { WhatsAppService } from './whatsapp.service';

// PrismaModule and RedisModule are global.
@Module({
  controllers: [
    SheetsController,
    GoogleSheetsOAuthController,
    EmailFinderController,
    EmailFinderWorkerController,
    FbGroupsController,
    FbGroupsWorkerController,
    MetaAdsController,
    MetaAdsWorkerController,
    WhatsAppController,
    WhatsAppWorkerController,
    SocialPostsWorkerController,
  ],
  providers: [
    SheetsConfig,
    SheetsService,
    CvService,
    SheetsTimezoneService,
    EmailSuppressionService,
    GmailService,
    SocialPostsService,
    FollowUpRenderer,
    SheetsFollowUpService,
    EmailFinderService,
    ContactFormService,
    FbGroupsService,
    MetaAdOutreachService,
    MetaAdsService,
    WhatsAppService,
    FinderWorkerGuard,
  ],
})
export class SheetsModule {}
