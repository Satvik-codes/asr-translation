import { Injectable } from '@nestjs/common';

import { Segment, Speaker, SPEAKER_COLORS, segmentDuration } from '../common/models';
import { Audio, median, readWav } from '../media/wav';

/**
 * Per-speaker pitch measurement and a gender estimate.
 *
 * **Accuracy note.** The Python implementation used Praat (via parselmouth) for
 * pitch, with an autocorrelation method as its fallback. Praat has no Node
 * equivalent, so this port uses the autocorrelation path only. On clean speech
 * the two agree closely; on noisy or heavily compressed audio Praat's voicing
 * decision is the better of the two, so expect this to be somewhat less robust.
 *
 * That matters less than it sounds, because the pipeline does not rely on the
 * verdict: measured against a real clip, no acoustic method separated synthetic
 * male and female voices reliably, so a human confirms the speakers before any
 * voiceover is generated. This produces the starting suggestion, not the answer.
 */

const F0_THRESHOLD = 160;
const F0_FLOOR = 60;
const F0_CEILING = 400;

const MAX_SAMPLE_SECONDS = 30;
const CHUNK_SECONDS = 6;
const MIN_CHUNK_SECONDS = 1;
const MIN_SLICE = 0.4;

@Injectable()
export class GenderService {
  /**
   * Median fundamental frequency over voiced frames, by autocorrelation.
   *
   * Frames too quiet to be speech, or whose autocorrelation peak is weak
   * relative to zero lag, are treated as unvoiced and skipped - without that
   * test, silence and breath noise drag the median around.
   */
  medianF0(samples: Float32Array, rate: number): number | null {
    const frame = Math.floor(rate * 0.04);
    const hop = Math.floor(rate * 0.02);
    const lo = Math.floor(rate / F0_CEILING);
    const hi = Math.floor(rate / F0_FLOOR);
    if (samples.length < frame || hi <= lo) return null;

    const estimates: number[] = [];

    for (let offset = 0; offset + frame < samples.length; offset += hop) {
      const window = samples.subarray(offset, offset + frame);

      let energy = 0;
      let mean = 0;
      for (const value of window) mean += value;
      mean /= frame;
      for (const value of window) energy += (value - mean) ** 2;
      if (Math.sqrt(energy / frame) < 0.01) continue;

      let zeroLag = 0;
      for (let i = 0; i < frame; i++) zeroLag += (window[i] - mean) ** 2;
      if (zeroLag <= 0) continue;

      let bestLag = -1;
      let bestValue = -Infinity;
      for (let lag = lo; lag < Math.min(hi, frame); lag++) {
        let sum = 0;
        for (let i = 0; i + lag < frame; i++) {
          sum += (window[i] - mean) * (window[i + lag] - mean);
        }
        if (sum > bestValue) {
          bestValue = sum;
          bestLag = lag;
        }
      }

      if (bestLag > 0 && bestValue / zeroLag >= 0.3) {
        estimates.push(rate / bestLag);
      }
    }

    return estimates.length ? median(estimates) : null;
  }

  /**
   * Median of per-chunk medians.
   *
   * One reading over the whole concatenation lets a single shouted or noisy
   * passage drag a speaker across the threshold; measuring each chunk and
   * taking the middle reading does not.
   */
  private robustF0(chunks: Float32Array[], rate: number): number | null {
    const readings = chunks
      .map((chunk) => this.medianF0(chunk, rate))
      .filter((value): value is number => value !== null);
    return readings.length ? median(readings) : null;
  }

  /** This speaker's audio, longest turns first, capped in total length. */
  private chunksFor(
    audio: Audio,
    segments: Segment[],
  ): Float32Array[] {
    const out: Float32Array[] = [];
    let collected = 0;

    const longest = [...segments].sort(
      (a, b) => segmentDuration(b) - segmentDuration(a),
    );

    for (const segment of longest) {
      if (collected >= MAX_SAMPLE_SECONDS) break;
      if (segmentDuration(segment) < MIN_SLICE) continue;

      const from = Math.max(0, Math.floor(segment.start * audio.sampleRate));
      const to = Math.min(
        audio.samples.length,
        Math.floor(segment.end * audio.sampleRate),
      );
      const piece = audio.samples.subarray(from, to);
      if (piece.length < MIN_CHUNK_SECONDS * audio.sampleRate) continue;

      const step = Math.floor(CHUNK_SECONDS * audio.sampleRate);
      for (let at = 0; at < piece.length; at += step) {
        const window = piece.subarray(at, at + step);
        if (window.length < MIN_CHUNK_SECONDS * audio.sampleRate) continue;
        out.push(window);
        collected += window.length / audio.sampleRate;
        if (collected >= MAX_SAMPLE_SECONDS) break;
      }
    }

    return out;
  }

  /**
   * Classify by pitch alone, committing rather than hedging.
   *
   * An "unknown" band around the threshold is what forced every job to be
   * corrected by hand in an earlier version; the UI already makes a wrong call
   * a one-click fix, and the confirmation step catches it before anything is
   * rendered.
   */
  private fromPitch(f0: number | null): { gender: Speaker['gender']; confidence: number } {
    if (f0 === null) return { gender: 'unknown', confidence: 0 };
    const margin = Math.min(1, Math.abs(f0 - F0_THRESHOLD) / 45);
    return {
      gender: f0 < F0_THRESHOLD ? 'male' : 'female',
      confidence: Number((0.55 + 0.44 * margin).toFixed(3)),
    };
  }

  /**
   * Build the speaker list: talk time, colour, sample clip and a gender guess.
   *
   * Speakers come back in order of first appearance, so "Speaker 1" is whoever
   * talks first. Ordering by talk time instead made the labels move between
   * runs, which rendered them useless for following a panel.
   */
  profileSpeakers(audioPath: string, segments: Segment[]): Speaker[] {
    const audio = readWav(audioPath);

    const bySpeaker = new Map<string, Segment[]>();
    for (const segment of segments) {
      const list = bySpeaker.get(segment.speaker) ?? [];
      list.push(segment);
      bySpeaker.set(segment.speaker, list);
    }

    const ordered = [...bySpeaker.entries()].sort(
      (a, b) =>
        Math.min(...a[1].map((s) => s.start)) -
        Math.min(...b[1].map((s) => s.start)),
    );

    return ordered.map(([speakerId, own], index) => {
      const chunks = this.chunksFor(audio, own);
      const f0 = this.robustF0(chunks, audio.sampleRate);
      const { gender, confidence } = this.fromPitch(f0);

      const longest = own.reduce((best, current) =>
        segmentDuration(current) > segmentDuration(best) ? current : best,
      );

      return {
        id: speakerId,
        label: `Speaker ${index + 1}`,
        gender,
        genderConfidence: confidence,
        medianF0: f0 === null ? null : Number(f0.toFixed(1)),
        talkTime: Number(
          own.reduce((sum, s) => sum + segmentDuration(s), 0).toFixed(2),
        ),
        segmentCount: own.length,
        color: SPEAKER_COLORS[index % SPEAKER_COLORS.length],
        voiceId: null,
        voiceName: null,
        sampleStart: longest.start,
        sampleEnd: Math.min(longest.end, longest.start + 6),
        overridden: false,
      };
    });
  }
}
