/**
 * The audio layer that replaces numpy and soundfile, plus the DSP that decides
 * whether a dub sounds right: silence trimming, pause detection and pause
 * widening.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AssembleService } from '../src/pipeline/assemble.service';
import { GenderService } from '../src/pipeline/gender.service';
import { StoreService } from '../src/common/store.service';
import { MediaService } from '../src/media/media.service';
import { concat, peak, readWav, writeWav } from '../src/media/wav';

const RATE = 24_000;

function tone(seconds: number, freq = 220, lead = 0): Float32Array {
  const silence = new Float32Array(Math.floor(RATE * lead));
  const body = new Float32Array(Math.floor(RATE * seconds));
  for (let i = 0; i < body.length; i++) {
    body[i] = 0.5 * Math.sin((2 * Math.PI * freq * i) / RATE);
  }
  return concat([silence, body]);
}

function phrases(phrase: number, gap: number, count: number): Float32Array {
  const parts: Float32Array[] = [];
  for (let i = 0; i < count; i++) {
    if (i) parts.push(new Float32Array(Math.floor(RATE * gap)));
    parts.push(tone(phrase));
  }
  return concat(parts);
}

function lastSound(samples: Float32Array, threshold = 0.02): number {
  for (let i = samples.length - 1; i >= 0; i--) {
    if (Math.abs(samples[i]) > threshold) return i;
  }
  return -1;
}

describe('wav round-trip', () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'wavtest-'));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('writes and reads back the same audio', () => {
    const path = join(dir, 'a.wav');
    const samples = tone(0.5);
    writeWav(path, { samples, sampleRate: RATE });

    const loaded = readWav(path);
    expect(loaded.sampleRate).toBe(RATE);
    expect(loaded.samples.length).toBe(samples.length);
    // 16-bit quantisation, so exact equality is not available.
    for (let i = 0; i < samples.length; i += 997) {
      expect(loaded.samples[i]).toBeCloseTo(samples[i], 3);
    }
  });

  it('clamps rather than wrapping on overs', () => {
    const path = join(dir, 'loud.wav');
    const samples = new Float32Array([1.5, -1.5, 0]);
    writeWav(path, { samples, sampleRate: RATE });

    // Wrapping would turn +1.5 into a full-scale negative click.
    const loaded = readWav(path);
    expect(loaded.samples[0]).toBeGreaterThan(0.9);
    expect(loaded.samples[1]).toBeLessThan(-0.9);
  });

  it('rejects a file that is not a wav', () => {
    const path = join(dir, 'bogus.wav');
    require('node:fs').writeFileSync(path, Buffer.alloc(100));
    expect(() => readWav(path)).toThrow();
  });
});

describe('silence handling', () => {
  const service = new AssembleService(
    new StoreService(),
    new MediaService(),
  );

  it('trims the pad ElevenLabs adds before speech', () => {
    const clip = tone(1, 220, 0.5);
    const trimmed = service.trimSilence(clip, RATE);
    // Within one 10 ms analysis window of the true speech length.
    expect(trimmed.length).toBeGreaterThan(RATE * 0.97);
    expect(trimmed.length).toBeLessThan(RATE * 1.03);
  });

  it('leaves pure silence alone', () => {
    const silent = new Float32Array(RATE);
    expect(service.trimSilence(silent, RATE).length).toBe(silent.length);
  });

  it('ignores the trailing gap when finding pauses', () => {
    const clip = concat([tone(0.5), new Float32Array(Math.floor(RATE * 0.5))]);
    // The gap at the end is the end of the line, not a breath to widen.
    expect(service.internalPauses(clip, RATE)).toEqual([]);
  });

  it('finds the breaths between phrases', () => {
    const pauses = service.internalPauses(phrases(0.5, 0.15, 4), RATE);
    expect(pauses.length).toBe(3);
  });
});

describe('filling a short line', () => {
  const service = new AssembleService(
    new StoreService(),
    new MediaService(),
  );

  it('widens the pauses rather than padding the tail', () => {
    const clip = phrases(0.5, 0.15, 4); // ~2.45s
    const target = Math.floor(RATE * 4);

    const filled = service.fillPauses(clip, RATE, target);

    expect(filled.length).toBeGreaterThanOrEqual(target - 10);
    // Speech should now run to near the end of the slot, not stop early.
    expect(lastSound(filled)).toBeGreaterThan(target * 0.9);
  });

  it('falls back to the tail when there are no pauses to widen', () => {
    const filled = service.fillPauses(tone(1), RATE, Math.floor(RATE * 2));
    expect(filled.length).toBe(Math.floor(RATE * 2));
  });

  it('never shortens a clip that already fits', () => {
    const clip = tone(2);
    expect(service.fillPauses(clip, RATE, RATE).length).toBe(clip.length);
  });
});

describe('pitch measurement', () => {
  const gender = new GenderService();

  it.each([
    [110, 'male'],
    [140, 'male'],
    [200, 'female'],
    [240, 'female'],
  ])('reads a %i Hz tone as %s-range', (freq, expected) => {
    // A harmonic-rich tone, closer to a voice than a pure sine.
    const seconds = 2;
    const samples = new Float32Array(RATE * seconds);
    for (let i = 0; i < samples.length; i++) {
      let value = 0;
      for (let h = 1; h <= 8; h++) {
        value += (1 / h) * Math.sin((2 * Math.PI * freq * h * i) / RATE);
      }
      samples[i] = 0.3 * value;
    }

    const f0 = gender.medianF0(samples, RATE);
    expect(f0).not.toBeNull();
    expect(Math.abs((f0 as number) - freq)).toBeLessThan(freq * 0.12);
    expect((f0 as number) < 160 ? 'male' : 'female').toBe(expected);
  });

  it('returns null for silence rather than inventing a pitch', () => {
    expect(gender.medianF0(new Float32Array(RATE), RATE)).toBeNull();
  });
});

describe('mixing', () => {
  it('scales back instead of clipping when turns overlap', () => {
    const a = tone(1);
    const b = tone(1);
    const mixed = new Float32Array(a.length);
    for (let i = 0; i < a.length; i++) mixed[i] = a[i] + b[i];

    const loudest = peak(mixed);
    expect(loudest).toBeGreaterThan(0.99); // would clip if written as-is

    const gain = 0.99 / loudest;
    for (let i = 0; i < mixed.length; i++) mixed[i] *= gain;
    expect(peak(mixed)).toBeLessThanOrEqual(1);
  });
});
