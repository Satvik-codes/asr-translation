/**
 * Minimal WAV reading and writing.
 *
 * Replaces Python's `soundfile`. Everything the pipeline touches is 16-bit PCM
 * that ffmpeg produced moments earlier, so this deliberately handles that one
 * case well rather than the whole RIFF specification: anything unexpected
 * throws instead of guessing and producing silent or mangled audio.
 */
import { readFileSync, writeFileSync } from 'node:fs';

export interface Audio {
  /** Mono samples in -1..1. */
  samples: Float32Array;
  sampleRate: number;
}

const RIFF = 0x46464952; // "RIFF"
const WAVE = 0x45564157; // "WAVE"

export function readWav(path: string): Audio {
  const buffer = readFileSync(path);
  if (buffer.length < 44) throw new Error(`${path}: too short to be a wav`);
  if (buffer.readUInt32LE(0) !== RIFF || buffer.readUInt32LE(8) !== WAVE) {
    throw new Error(`${path}: not a RIFF/WAVE file`);
  }

  let offset = 12;
  let channels = 1;
  let sampleRate = 0;
  let bitsPerSample = 16;
  let format = 1;
  let data: Buffer | null = null;

  // Walk the chunk list: ffmpeg sometimes emits LIST/fact chunks before data.
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const body = offset + 8;

    if (id === 'fmt ') {
      format = buffer.readUInt16LE(body);
      channels = buffer.readUInt16LE(body + 2);
      sampleRate = buffer.readUInt32LE(body + 4);
      bitsPerSample = buffer.readUInt16LE(body + 14);
    } else if (id === 'data') {
      data = buffer.subarray(body, Math.min(body + size, buffer.length));
    }

    offset = body + size + (size % 2); // chunks are word-aligned
  }

  if (!data) throw new Error(`${path}: no data chunk`);
  if (format !== 1 && format !== 3) {
    throw new Error(`${path}: unsupported wav format ${format}`);
  }

  const bytes = bitsPerSample / 8;
  const frames = Math.floor(data.length / bytes / channels);
  const samples = new Float32Array(frames);

  // Downmix to mono; the pipeline is mono end to end.
  for (let frame = 0; frame < frames; frame++) {
    let sum = 0;
    for (let channel = 0; channel < channels; channel++) {
      const at = (frame * channels + channel) * bytes;
      if (format === 3) sum += data.readFloatLE(at);
      else if (bitsPerSample === 16) sum += data.readInt16LE(at) / 32768;
      else if (bitsPerSample === 32) sum += data.readInt32LE(at) / 2147483648;
      else throw new Error(`${path}: unsupported bit depth ${bitsPerSample}`);
    }
    samples[frame] = sum / channels;
  }

  return { samples, sampleRate };
}

export function writeWav(path: string, audio: Audio): void {
  const { samples, sampleRate } = audio;
  const dataBytes = samples.length * 2;
  const buffer = Buffer.alloc(44 + dataBytes);

  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(36 + dataBytes, 4);
  buffer.write('WAVE', 8, 'ascii');
  buffer.write('fmt ', 12, 'ascii');
  buffer.writeUInt32LE(16, 16); // PCM fmt chunk size
  buffer.writeUInt16LE(1, 20); // PCM
  buffer.writeUInt16LE(1, 22); // mono
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28); // byte rate
  buffer.writeUInt16LE(2, 32); // block align
  buffer.writeUInt16LE(16, 34); // bits
  buffer.write('data', 36, 'ascii');
  buffer.writeUInt32LE(dataBytes, 40);

  for (let i = 0; i < samples.length; i++) {
    // Clamp before rounding, or a value slightly over 1.0 wraps to full-scale
    // negative and becomes an audible click.
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    buffer.writeInt16LE(Math.round(clamped * 32767), 44 + i * 2);
  }

  writeFileSync(path, buffer);
}

/** Interpret raw little-endian 16-bit PCM, as returned by the TTS API. */
export function pcm16ToFloat(raw: Buffer): Float32Array {
  const samples = new Float32Array(Math.floor(raw.length / 2));
  for (let i = 0; i < samples.length; i++) {
    samples[i] = raw.readInt16LE(i * 2) / 32768;
  }
  return samples;
}

export function durationOf(audio: Audio): number {
  return audio.samples.length / audio.sampleRate;
}

export function peak(samples: Float32Array): number {
  let max = 0;
  for (const value of samples) {
    const magnitude = Math.abs(value);
    if (magnitude > max) max = magnitude;
  }
  return max;
}

export function concat(parts: Float32Array[]): Float32Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Float32Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

export function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

/** Per-window RMS, the basis for both silence trimming and pause detection. */
export function windowRms(
  samples: Float32Array,
  windowSize: number,
): Float64Array {
  const count = Math.floor(samples.length / windowSize);
  const out = new Float64Array(count);
  for (let w = 0; w < count; w++) {
    let sum = 0;
    const start = w * windowSize;
    for (let i = 0; i < windowSize; i++) {
      const value = samples[start + i];
      sum += value * value;
    }
    out[w] = Math.sqrt(sum / windowSize);
  }
  return out;
}
