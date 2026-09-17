import { join, resolve } from 'node:path';

/**
 * Every tunable in one place, read from the environment.
 *
 * Pricing constants live here too so the cost shown in the UI is the same
 * number the pipeline bills against, rather than a figure duplicated in the
 * frontend that quietly drifts out of date.
 */

const PROJECT_ROOT = resolve(__dirname, '..', '..', '..');

function num(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function bool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(raw.toLowerCase());
}

export interface AppConfig {
  elevenLabsApiKey: string;
  openAiApiKey: string;
  openAiModel: string;

  sttModel: string;
  ttsModelFinal: string;
  ttsModelPreview: string;

  /** How far a line's rate may move before it stops sounding like speech. */
  maxTempoUp: number;
  minTempoDown: number;
  ttsSpeedMax: number;

  ttsTimeoutMs: number;
  ttsRetries: number;
  /** Keep at or under the concurrent-request limit of your ElevenLabs plan. */
  ttsConcurrency: number;
  requestTimeoutMs: number;

  separationBackend: 'none' | 'elevenlabs';

  dataRoot: string;
  jobsDir: string;
  frontendDir: string;
  port: number;
}

export function loadConfig(): AppConfig {
  const dataRoot = process.env.DATA_DIR
    ? resolve(process.env.DATA_DIR)
    : join(PROJECT_ROOT, 'data');

  const backend = (process.env.SEPARATION_BACKEND ?? 'none').toLowerCase();

  return {
    elevenLabsApiKey: process.env.ELEVENLABS_API_KEY ?? '',
    openAiApiKey: process.env.OPENAI_API_KEY ?? '',
    openAiModel: process.env.OPENAI_MODEL ?? 'gpt-5.6-terra',

    sttModel: process.env.STT_MODEL ?? 'scribe_v2',
    ttsModelFinal: process.env.TTS_MODEL_FINAL ?? 'eleven_multilingual_v2',
    ttsModelPreview: process.env.TTS_MODEL_PREVIEW ?? 'eleven_flash_v2_5',

    maxTempoUp: num('MAX_TEMPO_UP', 1.6),
    minTempoDown: num('MIN_TEMPO_DOWN', 0.78),
    ttsSpeedMax: num('TTS_SPEED_MAX', 1.15),

    ttsTimeoutMs: num('TTS_TIMEOUT_MS', 90_000),
    ttsRetries: num('TTS_RETRIES', 2),
    ttsConcurrency: num('TTS_CONCURRENCY', 4),
    requestTimeoutMs: num('REQUEST_TIMEOUT_MS', 600_000),

    separationBackend: backend === 'elevenlabs' ? 'elevenlabs' : 'none',

    dataRoot,
    jobsDir: join(dataRoot, 'jobs'),
    frontendDir: process.env.FRONTEND_DIR
      ? resolve(process.env.FRONTEND_DIR)
      : join(PROJECT_ROOT, 'frontend', 'dist'),
    port: num('PORT', 8000),
  };
}

/** Pricing as published, September 2026. Used for the cost panel. */
export const SCRIBE_USD_PER_HOUR = 0.22;

export const TTS_USD_PER_1K_CHARS: Record<string, number> = {
  eleven_multilingual_v2: 0.1,
  eleven_v3: 0.1,
  eleven_flash_v2_5: 0.05,
  eleven_turbo_v2_5: 0.05,
};

/** USD per million tokens: [input, output]. */
export const OPENAI_USD_PER_1M: Record<string, [number, number]> = {
  'gpt-6-astra': [10, 50],
  'gpt-5.6-sol': [4, 20],
  'gpt-5.6-terra': [2, 12],
  'gpt-5.6-luna': [0.2, 1.2],
  'gpt-5-mini': [0.25, 2],
  'gpt-5-nano': [0.05, 0.4],
};

export const SAMPLE_RATE = 24_000;
export const GENDER_SAMPLE_RATE = 16_000;

export const CONFIG_TOKEN = 'APP_CONFIG';
