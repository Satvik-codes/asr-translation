import { Injectable } from '@nestjs/common';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { SAMPLE_RATE } from '../config/configuration';

const run = promisify(execFile);

export class MediaError extends Error {}

export interface ProbeSummary {
  duration: number;
  hasAudio: boolean;
  width: number | null;
  height: number | null;
  videoCodec: string | null;
  audioCodec: string | null;
}

/**
 * Every audio and video operation in the pipeline: extraction, tempo fitting
 * and the final mux. ffmpeg must be on PATH.
 */
@Injectable()
export class MediaService {
  private async ffmpeg(args: string[]): Promise<string> {
    try {
      const { stdout } = await run(args[0], args.slice(1), {
        maxBuffer: 64 * 1024 * 1024,
      });
      return stdout;
    } catch (error) {
      const err = error as { stderr?: string; message: string };
      // ffmpeg's real complaint is always in the last few stderr lines.
      const tail = (err.stderr ?? err.message)
        .trim()
        .split('\n')
        .slice(-6)
        .join(' | ');
      throw new MediaError(`${args[0]} failed: ${tail}`);
    }
  }

  async probe(path: string): Promise<ProbeSummary> {
    const stdout = await this.ffmpeg([
      'ffprobe',
      '-v', 'error',
      '-print_format', 'json',
      '-show_format',
      '-show_streams',
      path,
    ]);

    const info = JSON.parse(stdout) as {
      streams?: Array<Record<string, unknown>>;
      format?: { duration?: string };
    };
    const streams = info.streams ?? [];
    const video = streams.find((s) => s.codec_type === 'video');
    const audio = streams.find((s) => s.codec_type === 'audio');

    return {
      duration: Number(info.format?.duration ?? 0),
      hasAudio: audio !== undefined,
      width: (video?.width as number) ?? null,
      height: (video?.height as number) ?? null,
      videoCodec: (video?.codec_name as string) ?? null,
      audioCodec: (audio?.codec_name as string) ?? null,
    };
  }

  /** 16 kHz mono PCM - what the speech API wants and what pitch analysis reads. */
  async extractAudio(source: string, dest: string): Promise<void> {
    await this.ffmpeg([
      'ffmpeg', '-y', '-v', 'error',
      '-i', source,
      '-vn', '-ac', '1', '-ar', '16000',
      '-c:a', 'pcm_s16le',
      dest,
    ]);
  }

  async resample(
    source: string,
    dest: string,
    rate: number,
    channels = 1,
  ): Promise<void> {
    await this.ffmpeg([
      'ffmpeg', '-y', '-v', 'error',
      '-i', source,
      '-ac', String(channels), '-ar', String(rate),
      '-c:a', 'pcm_s16le',
      dest,
    ]);
  }

  async sliceAudio(
    source: string,
    dest: string,
    start: number,
    end: number,
  ): Promise<void> {
    await this.ffmpeg([
      'ffmpeg', '-y', '-v', 'error',
      '-ss', start.toFixed(3),
      '-to', end.toFixed(3),
      '-i', source,
      '-c:a', 'pcm_s16le',
      dest,
    ]);
  }

  /**
   * ffmpeg's atempo accepts 0.5-2.0 per instance, so anything outside that
   * range has to be chained.
   */
  atempoFilter(factor: number): string {
    const parts: string[] = [];
    let remaining = factor;
    while (remaining > 2) {
      parts.push('atempo=2.0');
      remaining /= 2;
    }
    while (remaining < 0.5) {
      parts.push('atempo=0.5');
      remaining /= 0.5;
    }
    parts.push(`atempo=${remaining.toFixed(6)}`);
    return parts.join(',');
  }

  async applyAtempo(
    source: string,
    dest: string,
    factor: number,
  ): Promise<void> {
    await this.ffmpeg([
      'ffmpeg', '-y', '-v', 'error',
      '-i', source,
      '-filter:a', this.atempoFilter(factor),
      '-ar', String(SAMPLE_RATE), '-ac', '1',
      dest,
    ]);
  }

  /**
   * Attach the dub as the only audio track.
   *
   * The original audio is never mixed in here. Music and effects reach the
   * output through the separated bed that assembly builds on, so mixing the
   * source again would bring the original voices back with it.
   */
  async mux(video: string, dub: string, out: string): Promise<void> {
    await this.ffmpeg([
      'ffmpeg', '-y', '-v', 'error',
      '-i', video, '-i', dub,
      '-map', '0:v:0', '-map', '1:a:0',
      '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k',
      '-shortest', out,
    ]);
  }
}
