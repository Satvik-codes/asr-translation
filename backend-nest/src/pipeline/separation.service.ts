import { Injectable } from '@nestjs/common';
import { mkdtempSync, openAsBlob, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  GENDER_SAMPLE_RATE,
  SAMPLE_RATE,
  loadConfig,
} from '../config/configuration';
import { MediaService } from '../media/media.service';
import { readWav, writeWav } from '../media/wav';

const ISOLATION_URL = 'https://api.elevenlabs.io/v1/audio-isolation';

export class SeparationError extends Error {}

export interface SeparationResult {
  method: string;
  detail: string;
  degraded: boolean;
}

/**
 * Split the original audio into voices and everything else.
 *
 * Two outputs:
 *
 * - **bed** - music, effects and room tone with the voices gone. The dub is
 *   laid on top of this, which is how the original atmosphere survives while
 *   the original speech does not.
 * - **vocals** - isolated speech. Never reaches the output; it is what pitch
 *   measurement reads, and pitch on clean speech is more reliable than pitch
 *   measured through a music bed.
 *
 * Off by default (`SEPARATION_BACKEND=none`), in which case the output carries
 * the dub alone. The Python implementation also offered a local demucs backend;
 * it is omitted here because it needs a GPU to be usable at all - on CPU it ran
 * roughly 14x realtime, over an hour for a five minute clip.
 */
@Injectable()
export class SeparationService {
  private readonly config = loadConfig();

  constructor(private readonly media: MediaService) {}

  async separate(
    sourceMedia: string,
    bedOut: string,
    vocalsOut: string,
  ): Promise<SeparationResult> {
    if (this.config.separationBackend === 'elevenlabs') {
      await this.isolateViaApi(sourceMedia, bedOut, vocalsOut);
      return {
        method: 'elevenlabs',
        detail: 'voice isolation, background recovered by subtraction',
        degraded: false,
      };
    }

    // No bed, and pitch is measured on the raw mix.
    await this.silentBed(sourceMedia, bedOut);
    await this.media.resample(sourceMedia, vocalsOut, GENDER_SAMPLE_RATE, 1);
    return {
      method: 'none',
      detail: 'original audio muted, no background kept',
      degraded: false,
    };
  }

  /** A full-length silent track, so assembly still has a canvas to mix onto. */
  private async silentBed(reference: string, dest: string): Promise<void> {
    const { duration } = await this.media.probe(reference);
    writeWav(dest, {
      samples: new Float32Array(Math.floor(duration * SAMPLE_RATE)),
      sampleRate: SAMPLE_RATE,
    });
  }

  /**
   * ElevenLabs voice isolation, then subtraction to recover the bed.
   *
   * The API returns speech only, so the background has to be derived. A plain
   * subtraction leaves audible speech behind whenever the model applied gain of
   * its own, so each short block is scaled by the least-squares factor that
   * best cancels it - which removes far more of the voice than a fixed 1:1
   * subtraction does.
   */
  private async isolateViaApi(
    sourceMedia: string,
    bedOut: string,
    vocalsOut: string,
  ): Promise<void> {
    const scratch = mkdtempSync(join(tmpdir(), 'sep-'));
    try {
      const mono = join(scratch, 'mono.wav');
      await this.media.resample(sourceMedia, mono, GENDER_SAMPLE_RATE, 1);

      const form = new FormData();
      form.append('audio', await openAsBlob(mono), 'mono.wav');
      form.append('file_format', 'pcm_s16le_16');

      const response = await fetch(ISOLATION_URL, {
        method: 'POST',
        headers: { 'xi-api-key': this.config.elevenLabsApiKey },
        body: form,
        signal: AbortSignal.timeout(this.config.requestTimeoutMs),
      });
      if (!response.ok) {
        const detail = (await response.text()).slice(0, 300);
        throw new SeparationError(
          `isolation returned ${response.status}: ${detail}`,
        );
      }

      const raw = Buffer.from(await response.arrayBuffer());
      const speech = new Float32Array(Math.floor(raw.length / 2));
      for (let i = 0; i < speech.length; i++) {
        speech[i] = raw.readInt16LE(i * 2) / 32768;
      }

      const original = readWav(mono).samples;
      const length = Math.min(speech.length, original.length);
      const bed = new Float32Array(length);

      const block = Math.floor(GENDER_SAMPLE_RATE / 10); // 100 ms
      for (let start = 0; start < length; start += block) {
        const end = Math.min(start + block, length);
        let dot = 0;
        let energy = 0;
        for (let i = start; i < end; i++) {
          dot += original[i] * speech[i];
          energy += speech[i] * speech[i];
        }
        const gain = energy > 1e-9 ? Math.max(0, Math.min(4, dot / energy)) : 0;
        for (let i = start; i < end; i++) {
          bed[i] = original[i] - gain * speech[i];
        }
      }

      const rawBed = join(scratch, 'bed_raw.wav');
      const rawVocals = join(scratch, 'vocals_raw.wav');
      writeWav(rawBed, { samples: bed, sampleRate: GENDER_SAMPLE_RATE });
      writeWav(rawVocals, {
        samples: speech.subarray(0, length),
        sampleRate: GENDER_SAMPLE_RATE,
      });

      await this.media.resample(rawBed, bedOut, SAMPLE_RATE, 1);
      await this.media.resample(rawVocals, vocalsOut, GENDER_SAMPLE_RATE, 1);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
}
