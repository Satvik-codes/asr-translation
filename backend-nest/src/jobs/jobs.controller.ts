import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  NotFoundException,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Res,
  Sse,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBody, ApiConsumes, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { Observable } from 'rxjs';
import { createWriteStream, existsSync } from 'node:fs';
import { basename } from 'node:path';

import { Job, REDUB_STAGES, findSpeaker } from '../common/models';
import { StoreService } from '../common/store.service';
import { PreferencesService } from '../common/preferences.service';
import { MediaService } from '../media/media.service';
import { AssembleService } from '../pipeline/assemble.service';
import { RunnerService } from '../pipeline/runner.service';
import { VoicesService } from '../pipeline/voices.service';
import {
  ConfirmSpeakersDto,
  CreateJobDto,
  UpdateSegmentDto,
  UpdateSpeakerDto,
} from './dto';

const MEDIA_FILES: Record<string, string | null> = {
  original: null, // resolved from the job's own filename
  dubbed: 'dubbed.mp4',
  dub: 'dub.wav',
  audio: 'audio.wav',
  bed: 'bed.wav',
  vocals: 'vocals.wav',
};

@ApiTags('jobs')
@Controller('api/jobs')
export class JobsController {
  constructor(
    private readonly store: StoreService,
    private readonly runner: RunnerService,
    private readonly voices: VoicesService,
    private readonly preferences: PreferencesService,
    private readonly media: MediaService,
    private readonly assembler: AssembleService,
  ) {}

  private get(jobId: string): Job {
    const job = this.store.loadJob(jobId);
    if (!job) throw new NotFoundException(`unknown job ${jobId}`);
    return job;
  }

  @Get()
  @ApiOperation({ summary: 'List all jobs, newest first' })
  list() {
    return this.store.listJobs();
  }

  @Post()
  @ApiOperation({ summary: 'Upload a video and start dubbing it' })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['file'],
      properties: {
        file: { type: 'string', format: 'binary' },
        target_language: { type: 'string', enum: ['hi', 'en'], default: 'hi' },
        speakers: { type: 'integer', minimum: 1, maximum: 32 },
        confirm_speakers: { type: 'boolean', default: true },
        preferred_voices: { type: 'string' },
      },
    },
  })
  @UseInterceptors(FileInterceptor('file'))
  async create(
    @UploadedFile() file: Express.Multer.File,
    @Body() dto: CreateJobDto,
  ) {
    if (!file) throw new BadRequestException('a video file is required');

    const preferred = (dto.preferred_voices ?? '')
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean);

    if (preferred.length) {
      const known = new Set((await this.voices.catalog()).map((v) => v.voiceId));
      const unknown = preferred.filter((id) => !known.has(id));
      if (unknown.length) {
        throw new BadRequestException(`unknown voice(s): ${unknown.join(', ')}`);
      }
    }

    const job = this.store.createJob({
      filename: file.originalname || 'upload.mp4',
      targetLanguage: dto.target_language ?? 'hi',
      speakerHint: dto.speakers ?? null,
      confirmSpeakers: dto.confirm_speakers ?? true,
      preferredVoices: preferred,
    });

    // Multer buffers the upload; write it where the pipeline expects it.
    await new Promise<void>((resolve, reject) => {
      const out = createWriteStream(this.store.sourcePath(job));
      out.on('error', reject);
      out.on('finish', () => resolve());
      out.end(file.buffer);
    });

    this.runner.runInBackground(job.id);
    return { id: job.id, status: job.status };
  }

  @Get(':jobId')
  @ApiOperation({ summary: 'Full job state: stages, segments, speakers, metrics' })
  getJob(@Param('jobId') jobId: string): Job {
    return this.get(jobId);
  }

  @Sse(':jobId/events')
  @ApiOperation({
    summary: 'Server-sent progress stream',
    description:
      'Emits a snapshot immediately, then one event per stage transition. ' +
      'Clients should still poll GET /api/jobs/{jobId} as the source of truth.',
  })
  events(@Param('jobId') jobId: string): Observable<MessageEvent> {
    const job = this.get(jobId);

    return new Observable((subscriber) => {
      // Send current state first so a client connecting late is not blank.
      subscriber.next({ data: { event: 'snapshot', job } } as MessageEvent);

      const unsubscribe = this.store.subscribe(jobId, (event) => {
        subscriber.next({ data: event } as MessageEvent);
        if (
          event.event === 'job' &&
          ['done', 'error'].includes(String(event.status))
        ) {
          subscriber.complete();
        }
      });

      return () => unsubscribe();
    });
  }

  @Patch(':jobId/segments/:segmentId')
  @ApiOperation({
    summary: 'Edit one translated line',
    description: 'Re-records only that line, then re-renders the video.',
  })
  patchSegment(
    @Param('jobId') jobId: string,
    @Param('segmentId', ParseIntPipe) segmentId: number,
    @Body() dto: UpdateSegmentDto,
  ): Job {
    const job = this.get(jobId);
    const segment = job.segments.find((s) => s.id === segmentId);
    if (!segment) throw new NotFoundException(`unknown segment ${segmentId}`);

    segment.translated = dto.translated;
    segment.edited = true;
    this.runner.resetStages(job, REDUB_STAGES);
    this.store.saveJob(job);

    this.runner.runInBackground(jobId, REDUB_STAGES);
    return job;
  }

  @Patch(':jobId/speakers/:speakerId')
  @ApiOperation({
    summary: "Change one speaker's gender or voice",
    description:
      "Re-records only that speaker's lines; everyone else is reused from cache.",
  })
  async patchSpeaker(
    @Param('jobId') jobId: string,
    @Param('speakerId') speakerId: string,
    @Body() dto: UpdateSpeakerDto,
  ): Promise<Job> {
    const job = this.get(jobId);
    const speaker = findSpeaker(job, speakerId);
    if (!speaker) throw new NotFoundException(`unknown speaker ${speakerId}`);

    // Gender and voice may arrive together; handle both before re-assigning so
    // a combined change does not briefly clear the voice and then repick.
    if (dto.gender) {
      speaker.gender = dto.gender;
      speaker.overridden = true;
      speaker.genderConfidence = dto.gender === 'unknown' ? 0 : 1;
      if (!dto.voice_id) {
        speaker.voiceId = null;
        speaker.voiceName = null;
      }
    }

    if (dto.voice_id) {
      const chosen = (await this.voices.catalog()).find(
        (v) => v.voiceId === dto.voice_id,
      );
      if (!chosen) throw new BadRequestException(`unknown voice ${dto.voice_id}`);
      speaker.voiceId = chosen.voiceId;
      speaker.voiceName = chosen.name;
      speaker.overridden = true;
      this.preferences.recordUsage([chosen.voiceId]);
    }

    if (!speaker.voiceId) {
      // Re-assign only this speaker, so correcting one gender does not shuffle
      // everyone else's voices.
      const taken = new Set(
        job.speakers
          .filter((s) => s.id !== speaker.id && s.voiceId)
          .map((s) => s.voiceId as string),
      );
      const pool = await this.voices.pool(
        speaker.gender === 'unknown' ? 'male' : speaker.gender,
        job.targetLanguage,
      );
      const all = await this.voices.fetchVoices();
      const choice =
        pool.find((v) => !taken.has(v.voiceId)) ??
        all.find((v) => !taken.has(v.voiceId)) ??
        pool[0] ??
        all[0];
      if (!choice) throw new BadRequestException('no voices available');
      speaker.voiceId = choice.voiceId;
      speaker.voiceName = choice.name;
    }

    this.runner.resetStages(job, REDUB_STAGES);
    this.store.saveJob(job);

    this.runner.runInBackground(jobId, REDUB_STAGES);
    return job;
  }

  @Post(':jobId/speakers/confirm')
  @ApiOperation({
    summary: 'Confirm who is who, then run the rest of the job',
    description:
      'Valid while the job is awaiting_speakers. Nothing has been synthesized ' +
      'at this point, so correcting a speaker here costs nothing.',
  })
  async confirmSpeakers(
    @Param('jobId') jobId: string,
    @Body() dto: ConfirmSpeakersDto,
  ): Promise<Job> {
    const job = this.get(jobId);
    const catalog = await this.voices.catalog();

    for (const choice of dto.speakers) {
      const speaker = findSpeaker(job, choice.id);
      if (!speaker) throw new NotFoundException(`unknown speaker ${choice.id}`);

      if (speaker.gender !== choice.gender) {
        speaker.gender = choice.gender;
        speaker.genderConfidence = 1;
        speaker.overridden = true;
        speaker.voiceId = null; // let assignment repick for the new gender
        speaker.voiceName = null;
      }

      if (choice.voice_id) {
        const chosen = catalog.find((v) => v.voiceId === choice.voice_id);
        if (!chosen) {
          throw new BadRequestException(`unknown voice ${choice.voice_id}`);
        }
        speaker.voiceId = chosen.voiceId;
        speaker.voiceName = chosen.name;
        speaker.overridden = true;
        this.preferences.recordUsage([chosen.voiceId]);
      }
    }

    job.speakersConfirmed = true;
    job.status = 'running';
    this.store.saveJob(job);

    this.runner.runInBackground(jobId);
    return job;
  }

  @Get(':jobId/speakers/:speakerId/sample')
  @ApiOperation({
    summary: "A few seconds of a speaker's original voice",
    description: 'So the gender call can be made by ear rather than from a number.',
  })
  async speakerSample(
    @Param('jobId') jobId: string,
    @Param('speakerId') speakerId: string,
    @Res() res: Response,
  ): Promise<void> {
    const job = this.get(jobId);
    const speaker = findSpeaker(job, speakerId);
    if (!speaker || speaker.sampleStart === null) {
      throw new NotFoundException('no sample for this speaker');
    }

    const clip = this.store.pathFor(jobId, `sample_${speakerId}.wav`);
    if (!existsSync(clip)) {
      const source = this.store.pathFor(jobId, 'audio.wav');
      if (!existsSync(source)) {
        throw new NotFoundException('audio not extracted yet');
      }
      await this.media.sliceAudio(
        source,
        clip,
        speaker.sampleStart,
        speaker.sampleEnd ?? speaker.sampleStart + 5,
      );
    }

    res.type('audio/wav').sendFile(clip);
  }

  @Post(':jobId/redub')
  @ApiOperation({ summary: 'Re-render without changing anything' })
  redub(@Param('jobId') jobId: string) {
    const job = this.get(jobId);
    this.runner.resetStages(job, REDUB_STAGES);
    this.store.saveJob(job);
    this.runner.runInBackground(jobId, REDUB_STAGES);
    return { id: jobId, status: 'running' };
  }

  @Get(':jobId/media/:kind')
  @ApiOperation({
    summary: 'Stream a media file',
    description:
      'kind is one of original, dubbed, dub, audio, bed, vocals. Supports ' +
      'range requests, which the video players need in order to seek.',
  })
  media_(
    @Param('jobId') jobId: string,
    @Param('kind') kind: string,
    @Res() res: Response,
  ): void {
    const job = this.get(jobId);
    if (!(kind in MEDIA_FILES)) {
      throw new NotFoundException(`unknown media ${kind}`);
    }

    const path =
      kind === 'original'
        ? this.store.sourcePath(job)
        : this.store.pathFor(jobId, MEDIA_FILES[kind] as string);

    if (!existsSync(path)) {
      throw new NotFoundException(`${kind} is not ready yet`);
    }
    // sendFile handles Range itself, so seeking works in both players.
    res.sendFile(path, { headers: { 'Content-Disposition': `inline; filename="${basename(path)}"` } });
  }

  @Get(':jobId/tts/:segmentId')
  @ApiOperation({ summary: 'The rendered voiceover clip for one line' })
  ttsClip(
    @Param('jobId') jobId: string,
    @Param('segmentId', ParseIntPipe) segmentId: number,
    @Res() res: Response,
  ): void {
    this.get(jobId);
    const path = this.store.ttsPath(jobId, segmentId);
    if (!existsSync(path)) throw new NotFoundException('clip not rendered');
    res.type('audio/wav').sendFile(path);
  }

  @Get(':jobId/export/:kind')
  @ApiOperation({
    summary: 'Export subtitles or the raw job',
    description: 'kind is one of srt, srt-translated, json.',
  })
  export(
    @Param('jobId') jobId: string,
    @Param('kind') kind: string,
    @Res() res: Response,
  ): void {
    const job = this.get(jobId);

    if (kind === 'json') {
      res.json(job);
      return;
    }
    if (kind === 'srt' || kind === 'srt-translated') {
      res
        .type('text/plain')
        .send(this.assembler.toSrt(job.segments, kind === 'srt-translated'));
      return;
    }
    throw new NotFoundException(`unknown export ${kind}`);
  }

  @Delete(':jobId')
  @ApiOperation({ summary: 'Delete a job and everything it produced' })
  remove(@Param('jobId') jobId: string) {
    this.get(jobId);
    this.store.deleteJob(jobId);
    return { deleted: jobId };
  }
}
