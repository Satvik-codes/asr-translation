import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';

/** Multipart form fields arrive as strings, so booleans and numbers are coerced. */
const toBool = ({ value }: { value: unknown }) =>
  typeof value === 'string'
    ? ['1', 'true', 'yes', 'on'].includes(value.toLowerCase())
    : Boolean(value);

export class CreateJobDto {
  @ApiPropertyOptional({
    enum: ['hi', 'en'],
    default: 'hi',
    description: 'Language to dub into. The source is detected automatically.',
  })
  @IsOptional()
  @IsIn(['hi', 'en'])
  target_language?: 'hi' | 'en' = 'hi';

  @ApiPropertyOptional({
    minimum: 1,
    maximum: 32,
    description: 'Expected speaker count. Improves diarization when known.',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(32)
  speakers?: number;

  @ApiPropertyOptional({
    default: true,
    description:
      'Pause after speaker detection and wait for the genders to be confirmed ' +
      'before spending anything on voiceover.',
  })
  @IsOptional()
  @Transform(toBool)
  @IsBoolean()
  confirm_speakers?: boolean = true;

  @ApiPropertyOptional({
    description:
      'Comma-separated voice IDs pinned to Speaker 1, 2, 3 in order. ' +
      'Unpinned speakers get a distinct voice matching their gender.',
  })
  @IsOptional()
  @IsString()
  preferred_voices?: string;
}

export class UpdateSegmentDto {
  @ApiProperty({ description: 'Replacement translated text for this line.' })
  @IsString()
  translated!: string;
}

export class UpdateSpeakerDto {
  @ApiPropertyOptional({ enum: ['male', 'female', 'unknown'] })
  @IsOptional()
  @IsIn(['male', 'female', 'unknown'])
  gender?: 'male' | 'female' | 'unknown';

  @ApiPropertyOptional({ description: 'Voice ID from GET /api/voices.' })
  @IsOptional()
  @IsString()
  voice_id?: string;
}

export class SpeakerChoiceDto {
  @ApiProperty({ description: 'Speaker ID as returned by the job.' })
  @IsString()
  id!: string;

  @ApiProperty({ enum: ['male', 'female', 'unknown'] })
  @IsIn(['male', 'female', 'unknown'])
  gender!: 'male' | 'female' | 'unknown';

  @ApiPropertyOptional({ description: 'Leave unset to auto-assign by gender.' })
  @IsOptional()
  @IsString()
  voice_id?: string;
}

export class ConfirmSpeakersDto {
  @ApiProperty({ type: [SpeakerChoiceDto] })
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => SpeakerChoiceDto)
  speakers!: SpeakerChoiceDto[];
}

export class SetFavoriteDto {
  @ApiProperty({ description: 'True to pin this voice to the top of the list.' })
  @IsBoolean()
  favorite!: boolean;
}
