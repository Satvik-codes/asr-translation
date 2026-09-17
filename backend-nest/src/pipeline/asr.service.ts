import { Injectable } from '@nestjs/common';
import { openAsBlob } from 'node:fs';

import { loadConfig } from '../config/configuration';
import { Segment, Word } from '../common/models';

const STT_URL = 'https://api.elevenlabs.io/v1/speech-to-text';

// Scribe returns a flat word stream, so the speaker turns are rebuilt here.
const MAX_GAP = 0.7; // a pause longer than this ends a segment
const SOFT_MAX_LEN = 12; // past this, break at the next sentence end
const HARD_MAX_LEN = 20; // never let a segment exceed this
const SENTENCE_END = /[.!?。।؟]\s*$/;

export class AsrError extends Error {}

interface ScribeWord {
  text?: string;
  start?: number;
  end?: number;
  type?: string;
  speaker_id?: string;
  logprob?: number;
}

interface ScribePayload {
  language_code?: string;
  words?: ScribeWord[];
}

@Injectable()
export class AsrService {
  private readonly config = loadConfig();

  /** Transcribe and diarize in one call. */
  async transcribe(
    audioPath: string,
    speakerHint: number | null,
  ): Promise<ScribePayload> {
    if (!this.config.elevenLabsApiKey) {
      throw new AsrError('ELEVENLABS_API_KEY is not set');
    }

    const form = new FormData();
    form.append('file', await openAsBlob(audioPath), 'audio.wav');
    form.append('model_id', this.config.sttModel);
    form.append('diarize', 'true');
    form.append('timestamps_granularity', 'word');
    form.append('tag_audio_events', 'true');
    // language_code is deliberately omitted so the source is auto-detected.
    form.append('temperature', '0');
    form.append('seed', '42');
    if (speakerHint) form.append('num_speakers', String(speakerHint));

    const response = await fetch(STT_URL, {
      method: 'POST',
      headers: { 'xi-api-key': this.config.elevenLabsApiKey },
      body: form,
      signal: AbortSignal.timeout(this.config.requestTimeoutMs),
    });

    if (!response.ok) {
      const body = (await response.text()).slice(0, 400);
      throw new AsrError(`Scribe returned ${response.status}: ${body}`);
    }
    return (await response.json()) as ScribePayload;
  }

  /**
   * Group the flat word stream into speaker turns.
   *
   * A new segment starts when the speaker changes, after a pause longer than
   * MAX_GAP, or when the turn has run long enough that it should break at the
   * next sentence boundary.
   */
  wordsToSegments(payload: ScribePayload): Segment[] {
    const language = payload.language_code ?? null;
    const words = (payload.words ?? []).filter((w) => w.type !== 'audio_event');

    const segments: Segment[] = [];
    let buffer: ScribeWord[] = [];

    const speakerOf = (word: ScribeWord) => word.speaker_id ?? 'speaker_0';

    const flush = () => {
      const spoken = buffer.filter((w) => w.type === 'word');
      if (!spoken.length) {
        buffer = [];
        return;
      }
      const text = buffer.map((w) => w.text ?? '').join('').trim();
      if (!text) {
        buffer = [];
        return;
      }

      segments.push({
        id: segments.length,
        start: spoken[0].start ?? 0,
        end: spoken[spoken.length - 1].end ?? 0,
        speaker: speakerOf(spoken[0]),
        text,
        language,
        words: spoken.map(
          (w): Word => ({
            text: w.text ?? '',
            start: w.start ?? null,
            end: w.end ?? null,
            speakerId: w.speaker_id ?? null,
            logprob: w.logprob ?? null,
          }),
        ),
        translated: null,
        edited: false,
        slotEnd: null,
        ttsDuration: null,
        speed: null,
        atempo: null,
        drift: null,
      });
      buffer = [];
    };

    for (const word of words) {
      if (word.type === 'spacing') {
        if (buffer.length) buffer.push(word);
        continue;
      }

      const spoken = buffer.filter((w) => w.type === 'word');
      if (spoken.length) {
        const previous = spoken[spoken.length - 1];
        const start = word.start ?? 0;
        const gap = start - (previous.end ?? 0);
        const length = start - (spoken[0].start ?? 0);
        const soFar = buffer.map((w) => w.text ?? '').join('');

        if (
          speakerOf(word) !== speakerOf(previous) ||
          gap > MAX_GAP ||
          length > HARD_MAX_LEN ||
          (length > SOFT_MAX_LEN && SENTENCE_END.test(soFar))
        ) {
          flush();
        }
      }

      buffer.push(word);
    }

    flush();
    return segments;
  }
}
