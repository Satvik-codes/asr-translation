import {
  Body,
  Controller,
  Get,
  NotFoundException,
  Param,
  Post,
  Put,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';

import { PreferencesService } from '../common/preferences.service';
import { VoicesService } from '../pipeline/voices.service';
import { SetFavoriteDto } from '../jobs/dto';

@ApiTags('voices')
@Controller('api/voices')
export class VoicesController {
  constructor(
    private readonly voices: VoicesService,
    private readonly preferences: PreferencesService,
  ) {}

  @Get()
  @ApiOperation({
    summary: 'Every available voice, merged with your favourites and history',
  })
  catalog() {
    return this.voices.catalog();
  }

  @Put(':voiceId/favorite')
  @ApiOperation({ summary: 'Star or unstar a voice' })
  async setFavorite(
    @Param('voiceId') voiceId: string,
    @Body() dto: SetFavoriteDto,
  ) {
    const known = (await this.voices.catalog()).some(
      (v) => v.voiceId === voiceId,
    );
    if (!known) throw new NotFoundException(`unknown voice ${voiceId}`);
    this.preferences.setFavorite(voiceId, dto.favorite);
    return this.voices.catalog();
  }

  @Post(':voiceId/used')
  @ApiOperation({
    summary: 'Record a manual pick so it surfaces under "recently used"',
  })
  markUsed(@Param('voiceId') voiceId: string) {
    this.preferences.recordUsage([voiceId]);
    return this.voices.catalog();
  }
}
