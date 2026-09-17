import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

import { SAMPLE_RATE, loadConfig } from '../config/configuration';
import { Segment, Speaker } from '../common/models';
import { StoreService } from '../common/store.service';
import { pcm16ToFloat, writeWav } from '../media/wav';
import { computeSlots, targetSeconds } from './timeline';

const TTS_URL = 'https://api.elevenlabs.io/v1/text-to-speech';

const VOICE_SETTINGS = {
  stability: 0.45, // news delivery wants expressiveness, not monotone
  similarity_boost: 0.8,
  style: 0,
  use_speaker_boost: true,
};

export class TtsError extends Error {}

interface RenderJob {
  segment: Segment;
  speaker: Speaker;
  target: number;
  dest: string;
  metaPath: string;
  fingerprint: string;
}

@Injectable()
export class TtsService {
  private readonly config = loadConfig();

  constructor(private readonly store: StoreService) {}

  private fingerprint(
    text: string,
    voiceId: string,
    model: string,
    speed: number,
  ): string {
    return createHash('sha256')
      .update(`${text}|${voiceId}|${model}|${speed.toFixed(3)}`)
      .digest('hex')
      .slice(0, 16);
  }

  /**
   * Render one segment to a 24 kHz mono wav; returns its duration in seconds.
   *
   * Retries transient failures rather than waiting out a long timeout - a
   * stalled request used to hang an entire re-dub with nothing on screen.
   */
  async synthesize(
    text: string,
    voiceId: string,
    model: string,
    speed: number,
    dest: string,
  ): Promise<number> {
    if (!this.config.elevenLabsApiKey) {
      throw new TtsError('ELEVENLABS_API_KEY is not set');
    }

    const url = `${TTS_URL}/${voiceId}?output_format=pcm_${SAMPLE_RATE}`;
    const body = JSON.stringify({
      text,
      model_id: model,
      voice_settings: { ...VOICE_SETTINGS, speed: Number(speed.toFixed(3)) },
    });

    let lastError: unknown = null;

    for (let attempt = 0; attempt <= this.config.ttsRetries; attempt++) {
      let response: Response;
      try {
        response = await fetch(url, {
          method: 'POST',
          headers: {
            'xi-api-key': this.config.elevenLabsApiKey,
            'Content-Type': 'application/json',
          },
          body,
          signal: AbortSignal.timeout(this.config.ttsTimeoutMs),
        });
      } catch (error) {
        lastError = error;
        if (attempt < this.config.ttsRetries) {
          await sleep(1500 * (attempt + 1));
          continue;
        }
        throw new TtsError(`TTS request failed after retries: ${String(error)}`);
      }

      // Rate limiting and upstream hiccups are worth another go; a 400 is not.
      if (
        [429, 500, 502, 503, 504].includes(response.status) &&
        attempt < this.config.ttsRetries
      ) {
        await sleep(1500 * (attempt + 1));
        continue;
      }
      if (!response.ok) {
        const detail = (await response.text()).slice(0, 400);
        throw new TtsError(`TTS returned ${response.status}: ${detail}`);
      }

      const raw = Buffer.from(await response.arrayBuffer());
      const samples = pcm16ToFloat(raw);
      if (!samples.length) throw new TtsError('TTS returned no audio');

      writeWav(dest, { samples, sampleRate: SAMPLE_RATE });
      return samples.length / SAMPLE_RATE;
    }

    throw new TtsError(`TTS request failed: ${String(lastError)}`);
  }

  /** A previous render of exactly this text, voice and model, if there is one. */
  private cached(
    metaPath: string,
    dest: string,
    fingerprint: string,
  ): { duration: number; speed: number } | null {
    if (!existsSync(metaPath) || !existsSync(dest)) return null;
    try {
      const meta = JSON.parse(readFileSync(metaPath, 'utf-8'));
      return meta.fingerprint === fingerprint
        ? { duration: Number(meta.duration), speed: Number(meta.speed ?? 1) }
        : null;
    } catch {
      return null;
    }
  }

  /**
   * Synthesize every segment, aiming each render at its slot.
   *
   * Segments are independent, so the ones that actually need rendering go out
   * concurrently. Rendering one at a time is what made changing a single
   * speaker's voice feel like the job had hung: a fifty-line video meant fifty
   * sequential round trips, each able to stall for the full request timeout.
   *
   * Anything whose text, voice and model are unchanged is reused from the last
   * render, so switching one speaker only pays for that speaker's lines.
   */
  async synthesizeAll(
    jobId: string,
    segments: Segment[],
    speakers: Speaker[],
    totalDuration: number,
    model: string,
    onProgress?: (done: number, total: number) => void,
  ): Promise<number> {
    const voiceBySpeaker = new Map(speakers.map((s) => [s.id, s]));
    const slots = computeSlots(segments, totalDuration);

    const pending: RenderJob[] = [];
    let done = 0;
    const total = segments.length;

    segments.forEach((segment, index) => {
      const text = (segment.translated ?? '').trim();
      const dest = this.store.ttsPath(jobId, segment.id);
      const metaPath = this.store.ttsMetaPath(jobId, segment.id);
      segment.slotEnd = Number(slots[index].preferredEnd.toFixed(4));

      if (!text) {
        segment.ttsDuration = 0;
        segment.speed = 1;
        rmSync(dest, { force: true });
        rmSync(metaPath, { force: true });
        done++;
        return;
      }

      const speaker = voiceBySpeaker.get(segment.speaker);
      if (!speaker?.voiceId) {
        throw new TtsError(`no voice assigned for speaker ${segment.speaker}`);
      }

      const fingerprint = this.fingerprint(text, speaker.voiceId, model, 1);
      const meta = this.cached(metaPath, dest, fingerprint);
      if (meta) {
        segment.ttsDuration = Number(meta.duration.toFixed(3));
        segment.speed = Number(meta.speed.toFixed(3));
        done++;
        return;
      }

      pending.push({
        segment,
        speaker,
        target: targetSeconds(slots[index]),
        dest,
        metaPath,
        fingerprint,
      });
    });

    onProgress?.(done, total);
    if (!pending.length) return 0;

    let characters = 0;

    const render = async (job: RenderJob): Promise<void> => {
      const text = (job.segment.translated ?? '').trim();
      let duration = await this.synthesize(
        text,
        job.speaker.voiceId!,
        model,
        1,
        job.dest,
      );
      let used = text.length;
      let speed = 1;

      // Overshooting its own turn is the common case translating into a longer
      // language; nudge the voice faster before atempo has to.
      if (job.target > 0 && duration / job.target > 1.05) {
        speed = Math.min(duration / job.target, this.config.ttsSpeedMax);
        if (speed > 1.005) {
          duration = await this.synthesize(
            text,
            job.speaker.voiceId!,
            model,
            speed,
            job.dest,
          );
          used += text.length;
        }
      }

      writeFileSync(
        job.metaPath,
        JSON.stringify({ fingerprint: job.fingerprint, duration, speed }),
        'utf-8',
      );
      job.segment.ttsDuration = Number(duration.toFixed(3));
      job.segment.speed = Number(speed.toFixed(3));

      done++;
      characters += used;
      onProgress?.(done, total);
    };

    // A small worker pool: each worker pulls the next job until none are left.
    const queue = [...pending];
    const workers = Math.max(
      1,
      Math.min(this.config.ttsConcurrency, pending.length),
    );
    await Promise.all(
      Array.from({ length: workers }, async () => {
        for (;;) {
          const job = queue.shift();
          if (!job) return;
          await render(job);
        }
      }),
    );

    return characters;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
