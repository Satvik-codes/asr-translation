import { Controller, Get } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';

import { loadConfig } from './config/configuration';

@ApiTags('health')
@Controller('api/health')
export class HealthController {
  @Get()
  @ApiOperation({
    summary: 'Liveness check, and whether both API keys were loaded',
  })
  health() {
    const config = loadConfig();
    return {
      ok: true,
      elevenlabs_key: Boolean(config.elevenLabsApiKey),
      openai_key: Boolean(config.openAiApiKey),
      openai_model: config.openAiModel,
      separation_backend: config.separationBackend,
    };
  }
}
