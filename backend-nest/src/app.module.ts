import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { join } from 'node:path';

import { StoreService } from './common/store.service';
import { PreferencesService } from './common/preferences.service';
import { MediaService } from './media/media.service';
import { AsrService } from './pipeline/asr.service';
import { AssembleService } from './pipeline/assemble.service';
import { GenderService } from './pipeline/gender.service';
import { RunnerService } from './pipeline/runner.service';
import { SeparationService } from './pipeline/separation.service';
import { TranslateService } from './pipeline/translate.service';
import { TtsService } from './pipeline/tts.service';
import { VoicesService } from './pipeline/voices.service';
import { JobsController } from './jobs/jobs.controller';
import { VoicesController } from './voices/voices.controller';
import { HealthController } from './health.controller';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      // Absolute, so the keys load whether the process was started from the
      // project root, from dist/, or by a container with a different cwd.
      envFilePath: [
        join(__dirname, '..', '.env'),
        join(__dirname, '..', '..', '.env'),
        '.env',
      ],
    }),
  ],
  controllers: [JobsController, VoicesController, HealthController],
  providers: [
    StoreService,
    PreferencesService,
    MediaService,
    AsrService,
    GenderService,
    SeparationService,
    TranslateService,
    VoicesService,
    TtsService,
    AssembleService,
    RunnerService,
  ],
})
export class AppModule {}
