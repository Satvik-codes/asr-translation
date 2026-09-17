import { Injectable } from '@nestjs/common';
import OpenAI from 'openai';

import { loadConfig } from '../config/configuration';
import { Segment, Speaker, TargetLanguage, segmentDuration } from '../common/models';
import { charBudget } from './timeline';

const LANGUAGE_NAMES: Record<string, string> = { hi: 'Hindi', en: 'English' };

const BATCH_SIZE = 10;
const CONTEXT_SIZE = 2; // preceding segments sent for context, not re-translated
const OVERRUN_RATIO = 1.35; // past this a segment gets one shortening retry
const UNDERRUN_RATIO = 0.7; // below this it gets one lengthening retry

export class TranslationError extends Error {}

export interface TranslationUsage {
  input: number;
  output: number;
}

const SYSTEM_PROMPT = `You translate live news broadcasts for dubbing.

Rules:
- Translate from {source} into {target}. Output natural spoken {target}, the way a news anchor would say it, not literal written translation.
- Keep every proper noun intact: politicians, parties, places, organisations. Use the spelling that {target} news outlets use.
- The translation is read aloud over the original video, so each line must FILL its time slot without overflowing it. Every segment gives a \`budget\` in characters. Aim close to that budget - roughly 85-100% of it.
- Too short is as wrong as too long. If a literal translation would come out far under budget, render it the fuller way a news anchor would actually say it: keep the natural connectives and qualifiers rather than clipping to a headline. Never pad with invented facts.
- Preserve the speaker's tone: a question stays a question, an interruption stays clipped.
- Never merge or split segments. Return exactly one translation per requested id.
- If a segment is already in {target}, return it cleaned up rather than re-translating.

Return JSON only: {"translations": [{"id": <int>, "text": "<translation>"}]}`;

@Injectable()
export class TranslateService {
  private readonly config = loadConfig();

  private client(): OpenAI {
    if (!this.config.openAiApiKey) {
      throw new TranslationError('OPENAI_API_KEY is not set');
    }
    return new OpenAI({
      apiKey: this.config.openAiApiKey,
      timeout: this.config.requestTimeoutMs,
    });
  }

  private async call(
    client: OpenAI,
    system: string,
    payload: unknown,
    usage: TranslationUsage,
  ): Promise<Record<number, string>> {
    const response = await client.chat.completions.create({
      model: this.config.openAiModel,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: JSON.stringify(payload) },
      ],
      response_format: { type: 'json_object' },
    });

    usage.input += response.usage?.prompt_tokens ?? 0;
    usage.output += response.usage?.completion_tokens ?? 0;

    const content = response.choices[0]?.message?.content ?? '{}';
    let parsed: { translations?: Array<{ id: number; text?: string }> };
    try {
      parsed = JSON.parse(content);
    } catch {
      throw new TranslationError(
        `model returned non-JSON: ${content.slice(0, 200)}`,
      );
    }

    const out: Record<number, string> = {};
    for (const item of parsed.translations ?? []) {
      out[Number(item.id)] = (item.text ?? '').trim();
    }
    return out;
  }

  /**
   * Translate in context-overlapped batches, budgeting characters per slot.
   *
   * Batching with overlap is what keeps pronouns and names consistent across a
   * conversation; translating each line alone produces a transcript that reads
   * as though it were assembled by strangers.
   */
  async translateSegments(
    segments: Segment[],
    speakers: Speaker[],
    sourceLanguage: string | null,
    targetLanguage: TargetLanguage,
  ): Promise<TranslationUsage> {
    const client = this.client();
    const usage: TranslationUsage = { input: 0, output: 0 };

    const source =
      LANGUAGE_NAMES[sourceLanguage ?? ''] ??
      sourceLanguage ??
      'the source language';
    const target = LANGUAGE_NAMES[targetLanguage] ?? targetLanguage;
    const system = SYSTEM_PROMPT.replaceAll('{source}', source).replaceAll(
      '{target}',
      target,
    );

    const labelOf = (speakerId: string) =>
      speakers.find((s) => s.id === speakerId)?.label ?? speakerId;

    for (let start = 0; start < segments.length; start += BATCH_SIZE) {
      const batch = segments.slice(start, start + BATCH_SIZE);
      const context = segments.slice(Math.max(0, start - CONTEXT_SIZE), start);

      const budgets = new Map(
        batch.map((s) => [
          s.id,
          charBudget(segmentDuration(s), targetLanguage),
        ]),
      );

      const translations = await this.call(
        client,
        system,
        {
          context: context
            .filter((s) => s.translated)
            .map((s) => ({
              speaker: labelOf(s.speaker),
              original: s.text,
              translation: s.translated,
            })),
          segments: batch.map((s) => ({
            id: s.id,
            speaker: labelOf(s.speaker),
            seconds: Number(segmentDuration(s).toFixed(2)),
            budget: budgets.get(s.id),
            text: s.text,
          })),
        },
        usage,
      );

      for (const segment of batch) {
        segment.translated = translations[segment.id] ?? segment.translated ?? '';
      }

      // A line far under budget is the root cause of a dub that stops early:
      // no amount of slowing or pause-widening can honestly fill a slot the
      // translation has too few words for. Fix it at source.
      const shortfalls = batch.filter(
        (s) =>
          s.translated &&
          s.translated.length < (budgets.get(s.id) ?? 0) * UNDERRUN_RATIO,
      );
      if (shortfalls.length) {
        try {
          const fuller = await this.call(
            client,
            system,
            {
              instruction:
                'These translations are too short for the time the speaker takes, ' +
                'so the dub would finish early and leave them talking over silence. ' +
                'Re-render each one closer to its budget, in the fuller phrasing a ' +
                'news anchor would use. Keep the meaning and every proper noun. ' +
                'Do not invent facts or add new claims.',
              segments: shortfalls.map((s) => ({
                id: s.id,
                budget: budgets.get(s.id),
                seconds: Number(segmentDuration(s).toFixed(2)),
                current: s.translated,
                original: s.text,
              })),
            },
            usage,
          );
          for (const segment of shortfalls) {
            const candidate = fuller[segment.id];
            // Only take it if it is actually fuller - the model sometimes
            // returns the same line back.
            if (candidate && candidate.length > (segment.translated ?? '').length) {
              segment.translated = candidate;
            }
          }
        } catch {
          // Not fatal: assembly widens the line's pauses instead.
        }
      }

      const overruns = batch.filter(
        (s) =>
          s.translated &&
          s.translated.length > (budgets.get(s.id) ?? 0) * OVERRUN_RATIO,
      );
      if (overruns.length) {
        try {
          const tightened = await this.call(
            client,
            system,
            {
              instruction:
                'These translations are too long to fit their time slots. ' +
                'Rewrite each one shorter, at or under its budget, keeping the ' +
                'meaning and all proper nouns. Drop filler and honorifics first.',
              segments: overruns.map((s) => ({
                id: s.id,
                budget: budgets.get(s.id),
                current: s.translated,
                original: s.text,
              })),
            },
            usage,
          );
          for (const segment of overruns) {
            if (tightened[segment.id]) segment.translated = tightened[segment.id];
          }
        } catch {
          // A failed shortening pass is not fatal - assembly speeds the clip up
          // instead and reports the drift.
        }
      }
    }

    return usage;
  }
}
