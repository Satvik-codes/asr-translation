import { Injectable } from '@nestjs/common';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SAMPLE_RATE } from '../config/configuration';
import { loadConfig } from '../config/configuration';
import { Metrics, Segment } from '../common/models';
import { StoreService } from '../common/store.service';
import { MediaService } from '../media/media.service';
import { concat, median, peak, readWav, windowRms, writeWav } from '../media/wav';
import { Slot, computeSlots, planFit } from './timeline';

// Just enough taper to stop a hard cut clicking. At 3 ms this is inaudible but
// still lets one speaker stop and the next start on effectively the same sample.
const EDGE_FADE_MS = 3;

// Silence below this is treated as padding the TTS engine added, and removed,
// so speech begins on the segment's first sample rather than whenever the model
// decided to start talking.
const SILENCE_FLOOR_DB = -45;
const SILENCE_WINDOW_MS = 10;

const OVER_SPEED_FLAG = 1.25;

// Filling a short line: silence goes inside the line's own pauses rather than
// after its last word. A pause must be at least this long to count as a real
// breath worth widening, and none is stretched past the cap or it reads as a
// dropout.
const MIN_PAUSE_MS = 70;
const MAX_PAUSE_INSERT_MS = 900;

@Injectable()
export class AssembleService {
  private readonly config = loadConfig();

  constructor(
    private readonly store: StoreService,
    private readonly media: MediaService,
  ) {}

  /**
   * Drop leading and trailing near-silence from a TTS render.
   *
   * ElevenLabs pads most renders with a little silence. Left in place, that
   * padding is what makes a dub sound late even when the segment start is
   * correct, so it goes before anything is aligned.
   */
  trimSilence(clip: Float32Array, rate: number): Float32Array {
    if (!clip.length) return clip;
    const window = Math.max(1, Math.floor((rate * SILENCE_WINDOW_MS) / 1000));
    if (clip.length < window) return clip;

    const rms = windowRms(clip, window);
    const loudest = Math.max(...rms);
    if (loudest <= 0) return clip;

    const threshold = loudest * 10 ** (SILENCE_FLOOR_DB / 20);
    const loud = [...rms.keys()].filter((i) => rms[i] > threshold);
    if (!loud.length) return clip;

    return clip.subarray(
      loud[0] * window,
      Math.min(clip.length, (loud[loud.length - 1] + 1) * window),
    );
  }

  /**
   * Silent runs inside the clip - the breaths between phrases.
   *
   * Runs touching either edge are excluded: the clip is already de-padded, so
   * an edge run is not a pause the speaker took.
   */
  internalPauses(clip: Float32Array, rate: number): Array<[number, number]> {
    const window = Math.max(1, Math.floor((rate * SILENCE_WINDOW_MS) / 1000));
    if (clip.length < window * 3) return [];

    const rms = windowRms(clip, window);
    const loudest = Math.max(...rms);
    if (loudest <= 0) return [];

    const threshold = loudest * 10 ** (SILENCE_FLOOR_DB / 20);
    const minimum = Math.max(1, Math.floor(MIN_PAUSE_MS / SILENCE_WINDOW_MS));

    const runs: Array<[number, number]> = [];
    let start: number | null = null;

    rms.forEach((value, index) => {
      const quiet = value <= threshold;
      if (quiet && start === null) {
        start = index;
      } else if (!quiet && start !== null) {
        if (index - start >= minimum && start > 0) {
          runs.push([start * window, index * window]);
        }
        start = null;
      }
    });
    // A trailing run is ignored on purpose - it is the end of the line.
    return runs;
  }

  /**
   * Stretch a short line to its target by widening the pauses inside it.
   *
   * A dub simply padded at the end stops talking while the original speaker is
   * still going, which is what this exists to prevent. Widening the speaker's
   * own pauses keeps the line running to the end of its slot and sounds like
   * someone taking their time rather than someone stopping.
   */
  fillPauses(
    clip: Float32Array,
    rate: number,
    targetSamples: number,
  ): Float32Array {
    const deficit = targetSamples - clip.length;
    if (deficit <= 0) return clip;

    const pauses = this.internalPauses(clip, rate);
    if (!pauses.length) {
      return concat([clip, new Float32Array(deficit)]);
    }

    const total = pauses.reduce((sum, [from, to]) => sum + (to - from), 0);
    const cap = Math.floor((MAX_PAUSE_INSERT_MS / 1000) * rate);

    const pieces: Float32Array[] = [];
    let cursor = 0;
    let remaining = deficit;

    for (const [from, to] of pauses) {
      // Longer pauses absorb proportionally more, so the rhythm is preserved.
      const share = Math.max(
        0,
        Math.min(
          total ? Math.floor(deficit * ((to - from) / total)) : 0,
          cap,
          remaining,
        ),
      );
      pieces.push(clip.subarray(cursor, to));
      if (share) {
        pieces.push(new Float32Array(share));
        remaining -= share;
      }
      cursor = to;
    }

    pieces.push(clip.subarray(cursor));
    // Anything the caps refused still has to go somewhere.
    if (remaining > 0) pieces.push(new Float32Array(remaining));
    return concat(pieces);
  }

  private exactLength(clip: Float32Array, samples: number): Float32Array {
    if (samples <= 0) return new Float32Array(0);
    if (clip.length === samples) return clip;
    if (clip.length > samples) return clip.subarray(0, samples);
    return concat([clip, new Float32Array(samples - clip.length)]);
  }

  private edgeFade(clip: Float32Array, rate: number): Float32Array {
    const n = Math.min(
      Math.floor((rate * EDGE_FADE_MS) / 1000),
      Math.floor(clip.length / 2),
    );
    if (n <= 0) return clip;
    const out = Float32Array.from(clip);
    for (let i = 0; i < n; i++) {
      const ramp = i / n;
      out[i] *= ramp;
      out[out.length - 1 - i] *= ramp;
    }
    return out;
  }

  /**
   * Lay every dubbed clip onto the background bed at its exact start sample.
   *
   * Each clip is placed at `round(start * rate)` and cut at the next speaker's
   * first sample, which is what makes interruptions land where they do in the
   * original.
   */
  async assemble(
    jobId: string,
    segments: Segment[],
    totalDuration: number,
    dest: string,
    background?: string,
  ): Promise<Metrics> {
    const bed = background ?? this.store.bedPath(jobId);
    let track = new Float32Array(
      Math.round(totalDuration * SAMPLE_RATE) + SAMPLE_RATE,
    );

    if (existsSync(bed)) {
      const loaded = readWav(bed);
      track.set(loaded.samples.subarray(0, track.length), 0);
    }

    const slots = computeSlots(segments, totalDuration);
    const losses: number[] = [];
    let overSpeed = 0;

    const scratch = mkdtempSync(join(tmpdir(), 'dub-'));
    try {
      for (let index = 0; index < segments.length; index++) {
        const segment = segments[index];
        const slot = slots[index];
        const source = this.store.ttsPath(jobId, segment.id);
        segment.slotEnd = Number(slot.preferredEnd.toFixed(4));

        if (!(segment.translated ?? '').trim() || !existsSync(source)) {
          segment.drift = 0;
          segment.atempo = 1;
          continue;
        }

        const { clip, tempo, lost } = await this.fitClip(
          source,
          slot,
          scratch,
          segment.id,
        );

        segment.atempo = Number(tempo.toFixed(4));
        segment.ttsDuration = Number((clip.length / SAMPLE_RATE).toFixed(4));
        segment.drift = Number(lost.toFixed(4));
        losses.push(lost);
        if (tempo > OVER_SPEED_FLAG) overSpeed++;

        const offset = Math.round(slot.start * SAMPLE_RATE);
        const end = offset + clip.length;
        if (end > track.length) {
          const grown = new Float32Array(end);
          grown.set(track, 0);
          track = grown;
        }
        for (let i = 0; i < clip.length; i++) track[offset + i] += clip[i];
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }

    // Overlapping turns can stack above full scale; scale back rather than clip.
    const loudest = peak(track);
    if (loudest > 0.99) {
      const gain = 0.99 / loudest;
      for (let i = 0; i < track.length; i++) track[i] *= gain;
    }

    writeWav(dest, { samples: track, sampleRate: SAMPLE_RATE });

    return {
      medianDrift: losses.length ? Number(median(losses).toFixed(3)) : 0,
      maxDrift: losses.length ? Number(Math.max(...losses).toFixed(3)) : 0,
      segmentsOverSpeed: overSpeed,
      segmentsTotal: segments.length,
      wallTime: null,
    };
  }

  /** Load, de-pad, tempo-fit, pause-fill and hard-bound one clip. */
  private async fitClip(
    source: string,
    slot: Slot,
    scratch: string,
    segmentId: number,
  ): Promise<{ clip: Float32Array; tempo: number; lost: number }> {
    let clip = this.trimSilence(readWav(source).samples, SAMPLE_RATE);

    const plan = planFit(
      clip.length / SAMPLE_RATE,
      slot,
      this.config.maxTempoUp,
      this.config.minTempoDown,
    );

    if (Math.abs(plan.tempo - 1) > 0.005 && clip.length) {
      const staged = join(scratch, `in_${segmentId}.wav`);
      const stretched = join(scratch, `out_${segmentId}.wav`);
      writeWav(staged, { samples: clip, sampleRate: SAMPLE_RATE });
      await this.media.applyAtempo(staged, stretched, plan.tempo);
      clip = readWav(stretched).samples;
    }

    // atempo's output length is close to but not exactly target/tempo, so the
    // final length is forced here. That is what keeps placement sample-exact
    // rather than accumulating a few milliseconds of error per segment.
    const targetSamples = Math.round(plan.target * SAMPLE_RATE);
    const hardSamples = Math.round(
      Math.max(0, slot.hardEnd - slot.start) * SAMPLE_RATE,
    );
    const bounded = Math.min(targetSamples, hardSamples);

    // Short line: widen its pauses so it runs to the end of the slot instead of
    // finishing early and leaving the original speaker talking over silence.
    if (plan.fill > 0.01 && clip.length < bounded) {
      clip = this.fillPauses(clip, SAMPLE_RATE, bounded);
    }

    const lost =
      clip.length > bounded
        ? plan.truncated + (clip.length - bounded) / SAMPLE_RATE
        : plan.truncated;

    return {
      clip: this.edgeFade(this.exactLength(clip, bounded), SAMPLE_RATE),
      tempo: plan.tempo,
      lost,
    };
  }

  /** SubRip subtitles for either the original or the translated track. */
  toSrt(segments: Segment[], translated: boolean): string {
    const stamp = (value: number) => {
      const ms = Math.round(value * 1000);
      const h = Math.floor(ms / 3_600_000);
      const m = Math.floor((ms % 3_600_000) / 60_000);
      const s = Math.floor((ms % 60_000) / 1000);
      const milli = ms % 1000;
      return (
        `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:` +
        `${String(s).padStart(2, '0')},${String(milli).padStart(3, '0')}`
      );
    };

    const lines: string[] = [];
    let index = 1;
    for (const segment of segments) {
      const text = (translated ? segment.translated : segment.text) ?? '';
      if (!text.trim()) continue;
      lines.push(
        `${index}\n${stamp(segment.start)} --> ${stamp(segment.end)}\n${text.trim()}\n`,
      );
      index++;
    }
    return lines.join('\n');
  }
}
