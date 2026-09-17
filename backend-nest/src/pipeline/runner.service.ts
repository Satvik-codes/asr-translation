import { Injectable, Logger } from '@nestjs/common';
import { existsSync } from 'node:fs';

import {
  OPENAI_USD_PER_1M,
  SCRIBE_USD_PER_HOUR,
  TTS_USD_PER_1K_CHARS,
  loadConfig,
} from '../config/configuration';
import {
  Job,
  REDUB_STAGES,
  Stage,
  StageName,
  findStage,
} from '../common/models';
import { StoreService } from '../common/store.service';
import { PreferencesService } from '../common/preferences.service';
import { MediaService } from '../media/media.service';
import { AsrService } from './asr.service';
import { AssembleService } from './assemble.service';
import { GenderService } from './gender.service';
import { SeparationService } from './separation.service';
import { TranslateService } from './translate.service';
import { TtsService } from './tts.service';
import { VoicesService } from './voices.service';

class StageFailed extends Error {}

/**
 * Runs the ten pipeline stages and keeps the job on disk in step with them.
 *
 * Runs are serialized per job: rapid successive edits queue rather than running
 * two pipelines over the same directory, which would corrupt job.json through
 * concurrent writes. Each queued run re-reads the saved state on entry.
 */
@Injectable()
export class RunnerService {
  private readonly logger = new Logger(RunnerService.name);
  private readonly config = loadConfig();
  private readonly chains = new Map<string, Promise<unknown>>();

  constructor(
    private readonly store: StoreService,
    private readonly preferences: PreferencesService,
    private readonly media: MediaService,
    private readonly asr: AsrService,
    private readonly gender: GenderService,
    private readonly separation: SeparationService,
    private readonly translate: TranslateService,
    private readonly voices: VoicesService,
    private readonly tts: TtsService,
    private readonly assembler: AssembleService,
  ) {}

  /** Queue a run without blocking the request that triggered it. */
  runInBackground(jobId: string, only?: StageName[]): void {
    void this.run(jobId, only).catch((error) =>
      this.logger.error(`job ${jobId} failed: ${String(error)}`),
    );
  }

  run(jobId: string, only?: StageName[]): Promise<Job> {
    const previous = this.chains.get(jobId) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(() => this.execute(jobId, only));
    this.chains.set(jobId, next);
    return next;
  }

  resetStages(job: Job, names: StageName[]): void {
    for (const name of names) {
      const stage = findStage(job, name);
      stage.status = 'pending';
      stage.error = null;
      stage.duration = null;
      stage.message = null;
      stage.progress = null;
    }
  }

  private emit(job: Job, event: 'job' | 'stage' | 'partial', extra: object): void {
    this.store.publish(job.id, { event, ...extra });
  }

  /** Run one stage, recording timing and surfacing any failure onto the job. */
  private async stage<T>(
    job: Job,
    name: StageName,
    body: (stage: Stage) => Promise<T>,
  ): Promise<T> {
    const stage = findStage(job, name);
    stage.status = 'running';
    stage.startedAt = new Date().toISOString();
    stage.error = null;
    this.store.saveJob(job);
    this.emit(job, 'stage', { stage: name, status: 'running' });

    const started = Date.now();
    try {
      const result = await body(stage);
      stage.status = 'done';
      stage.endedAt = new Date().toISOString();
      stage.duration = Number(((Date.now() - started) / 1000).toFixed(2));
      stage.progress = null;
      this.store.saveJob(job);
      this.emit(job, 'stage', {
        stage: name,
        status: 'done',
        duration: stage.duration,
      });
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      stage.status = 'error';
      stage.error = message;
      stage.endedAt = new Date().toISOString();
      stage.duration = Number(((Date.now() - started) / 1000).toFixed(2));
      job.status = 'error';
      job.error = `${name}: ${message}`;
      this.store.saveJob(job);
      this.emit(job, 'stage', { stage: name, status: 'error', error: message });
      throw new StageFailed(message);
    }
  }

  private recost(job: Job): void {
    const usage = job.usage;
    usage.sttCost = Number(
      ((usage.sttSeconds / 3600) * SCRIBE_USD_PER_HOUR).toFixed(4),
    );
    usage.ttsCost = Number(
      (
        (usage.ttsCharacters / 1000) *
        (TTS_USD_PER_1K_CHARS[this.config.ttsModelFinal] ?? 0.1)
      ).toFixed(4),
    );
    const [rateIn, rateOut] = OPENAI_USD_PER_1M[this.config.openAiModel] ?? [2, 12];
    usage.translateCost = Number(
      (
        (usage.translateInputTokens / 1_000_000) * rateIn +
        (usage.translateOutputTokens / 1_000_000) * rateOut
      ).toFixed(4),
    );
  }

  private async execute(jobId: string, only?: StageName[]): Promise<Job> {
    const job = this.store.loadJob(jobId);
    if (!job) throw new Error(`unknown job ${jobId}`);

    const wanted = only ? new Set<StageName>(only) : null;
    const shouldRun = (name: StageName) => !wanted || wanted.has(name);

    job.status = 'running';
    job.error = null;
    this.store.saveJob(job);
    this.emit(job, 'job', { status: 'running' });

    const started = Date.now();
    const source = this.store.sourcePath(job);
    const audio = this.store.pathFor(job.id, 'audio.wav');
    const dub = this.store.pathFor(job.id, 'dub.wav');
    const dubbed = this.store.pathFor(job.id, 'dubbed.mp4');

    try {
      if (shouldRun('ingest')) {
        await this.stage(job, 'ingest', async (stage) => {
          const summary = await this.media.probe(source);
          this.store.writeJsonAtomic(
            this.store.pathFor(job.id, 'probe.json'),
            summary,
          );
          job.duration = Number(summary.duration.toFixed(3));
          stage.message = `${job.duration.toFixed(1)}s, ${summary.width}x${summary.height}`;
          if (!summary.hasAudio) throw new Error('this file has no audio track');
        });
      }

      if (shouldRun('extract')) {
        await this.stage(job, 'extract', async (stage) => {
          await this.media.extractAudio(source, audio);
          stage.message = '16 kHz mono';
        });
      }

      if (shouldRun('separate')) {
        await this.stage(job, 'separate', async (stage) => {
          const result = await this.separation.separate(
            source,
            this.store.bedPath(job.id),
            this.store.vocalsPath(job.id),
          );
          job.separationMethod = result.method;
          job.separationDegraded = result.degraded;
          stage.message = result.detail;
        });
      }

      if (shouldRun('transcribe')) {
        await this.stage(job, 'transcribe', async (stage) => {
          const payload = await this.asr.transcribe(audio, job.speakerHint);
          job.segments = this.asr.wordsToSegments(payload);
          job.sourceLanguage = payload.language_code ?? null;
          job.usage.sttSeconds = job.duration ?? 0;
          const found = new Set(job.segments.map((s) => s.speaker)).size;
          stage.message = `${job.segments.length} segments, ${found} speakers, language ${job.sourceLanguage}`;
          this.emit(job, 'partial', {
            segments: job.segments.length,
            language: job.sourceLanguage,
            speakers: found,
          });
        });
      }

      if (shouldRun('profile')) {
        await this.stage(job, 'profile', async (stage) => {
          const existing = new Map(job.speakers.map((s) => [s.id, s]));
          const vocals = this.store.vocalsPath(job.id);
          job.speakers = this.gender.profileSpeakers(
            existsSync(vocals) ? vocals : audio,
            job.segments,
          );
          // Keep any manual gender or voice choice across a re-run.
          for (const speaker of job.speakers) {
            const prior = existing.get(speaker.id);
            if (prior?.overridden) {
              speaker.gender = prior.gender;
              speaker.voiceId = prior.voiceId;
              speaker.voiceName = prior.voiceName;
              speaker.overridden = true;
            }
          }
          stage.message = `${job.speakers.length} speaker(s): ${job.speakers
            .map((s) => s.label)
            .join(', ')}`;
        });
      }

      // Everything above is cheap and reversible. Everything below spends money
      // on TTS and bakes a voice into the render, so this is where to stop and
      // let a human check who is who.
      if (job.confirmSpeakers && !job.speakersConfirmed && shouldRun('translate')) {
        job.status = 'awaiting_speakers';
        this.store.saveJob(job);
        this.emit(job, 'job', { status: 'awaiting_speakers' });
        return job;
      }

      if (shouldRun('translate')) {
        await this.stage(job, 'translate', async (stage) => {
          const used = await this.translate.translateSegments(
            job.segments,
            job.speakers,
            job.sourceLanguage,
            job.targetLanguage,
          );
          job.usage.translateInputTokens += used.input;
          job.usage.translateOutputTokens += used.output;
          stage.message = `${job.segments.length} segments into ${job.targetLanguage}`;
        });
      }

      if (shouldRun('assign')) {
        await this.stage(job, 'assign', async (stage) => {
          await this.voices.assignVoices(
            job.speakers,
            job.targetLanguage,
            job.preferredVoices,
          );
          this.preferences.recordUsage(
            job.speakers.map((s) => s.voiceId).filter((id): id is string => !!id),
          );
          stage.message = job.speakers
            .map((s) => `${s.label} -> ${s.voiceName}`)
            .join(', ');
        });
      }

      if (shouldRun('synthesize')) {
        await this.stage(job, 'synthesize', async (stage) => {
          let lastSaved = 0;
          const characters = await this.tts.synthesizeAll(
            job.id,
            job.segments,
            job.speakers,
            job.duration ?? 0,
            this.config.ttsModelFinal,
            (done, total) => {
              stage.progress = total ? Number((done / total).toFixed(3)) : 1;
              stage.message = `${done} of ${total} lines`;
              this.emit(job, 'stage', {
                stage: 'synthesize',
                status: 'running',
                progress: stage.progress,
              });
              // Persist at most once a second: the UI polls job.json, but
              // writing it per segment would thrash the disk.
              const now = Date.now();
              if (now - lastSaved > 1000) {
                lastSaved = now;
                this.store.saveJob(job);
              }
            },
          );
          job.usage.ttsCharacters += characters;
          stage.message = `${characters} characters synthesized`;
        });
      }

      if (shouldRun('assemble')) {
        await this.stage(job, 'assemble', async (stage) => {
          const bed = this.store.bedPath(job.id);
          const metrics = await this.assembler.assemble(
            job.id,
            job.segments,
            job.duration ?? 0,
            dub,
            existsSync(bed) ? bed : undefined,
          );
          job.metrics = { ...metrics, wallTime: job.metrics.wallTime };
          stage.message = `max truncation ${metrics.maxDrift?.toFixed(2)}s, ${metrics.segmentsOverSpeed} sped up`;
        });
      }

      if (shouldRun('mux')) {
        await this.stage(job, 'mux', async (stage) => {
          await this.media.mux(source, dub, dubbed);
          stage.message = 'dubbed.mp4';
        });
      }

      job.metrics.wallTime = Number(((Date.now() - started) / 1000).toFixed(2));
      this.recost(job);
      job.status = 'done';
      this.store.saveJob(job);
      this.emit(job, 'job', { status: 'done' });
    } catch (error) {
      if (!(error instanceof StageFailed)) {
        // Unexpected failure - still surface it rather than leaving the job
        // stuck on "running" forever.
        job.status = 'error';
        job.error = error instanceof Error ? error.message : String(error);
        this.store.saveJob(job);
      }
      this.emit(job, 'job', { status: 'error', error: job.error });
    }

    return job;
  }

  redubStages(): StageName[] {
    return REDUB_STAGES;
  }
}
