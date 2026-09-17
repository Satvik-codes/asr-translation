/**
 * The shapes every stage of the pipeline reads and writes.
 *
 * A job is a directory of plain JSON and audio files rather than database rows,
 * which keeps every intermediate inspectable by hand while debugging a dub.
 */

export type Gender = 'male' | 'female' | 'unknown';
export type StageStatus = 'pending' | 'running' | 'done' | 'error' | 'skipped';
export type JobStatus =
  | 'queued'
  | 'running'
  | 'awaiting_speakers'
  | 'done'
  | 'error';
export type TargetLanguage = 'hi' | 'en';

export const STAGES = [
  'ingest',
  'extract',
  'separate',
  'transcribe',
  'profile',
  'translate',
  'assign',
  'synthesize',
  'assemble',
  'mux',
] as const;

export type StageName = (typeof STAGES)[number];

/** Re-run when a translation is edited or a voice is swapped. */
export const REDUB_STAGES: StageName[] = ['synthesize', 'assemble', 'mux'];

/** Readable on a light background; assigned in order of first appearance. */
export const SPEAKER_COLORS = [
  '#2563eb',
  '#db2777',
  '#059669',
  '#d97706',
  '#7c3aed',
  '#dc2626',
];

export interface Word {
  text: string;
  start: number | null;
  end: number | null;
  speakerId: string | null;
  logprob: number | null;
}

export interface Segment {
  id: number;
  start: number;
  end: number;
  speaker: string;
  text: string;
  language: string | null;
  words: Word[];

  translated: string | null;
  edited: boolean;

  /** Where the original speaker stopped, clamped to the next speaker's start. */
  slotEnd: number | null;
  ttsDuration: number | null;
  /** Speaking rate requested at synthesis. */
  speed: number | null;
  /** Tempo applied afterwards by ffmpeg. */
  atempo: number | null;
  /** Seconds of speech that could not be fitted and were cut. */
  drift: number | null;
}

export interface Speaker {
  id: string;
  label: string;
  gender: Gender;
  genderConfidence: number;
  medianF0: number | null;
  talkTime: number;
  segmentCount: number;
  color: string;

  voiceId: string | null;
  voiceName: string | null;

  /** Longest clean slice, used for the "listen to this speaker" button. */
  sampleStart: number | null;
  sampleEnd: number | null;

  /** True once a human has set the gender or voice by hand. */
  overridden: boolean;
}

export interface Stage {
  name: StageName;
  status: StageStatus;
  startedAt: string | null;
  endedAt: string | null;
  duration: number | null;
  message: string | null;
  error: string | null;
  /** 0-1 while a long stage runs, so polling clients see movement. */
  progress: number | null;
}

export interface Usage {
  sttSeconds: number;
  ttsCharacters: number;
  translateInputTokens: number;
  translateOutputTokens: number;
  sttCost: number;
  ttsCost: number;
  translateCost: number;
}

export interface Metrics {
  medianDrift: number | null;
  maxDrift: number | null;
  segmentsOverSpeed: number;
  segmentsTotal: number;
  wallTime: number | null;
}

export interface Job {
  id: string;
  createdAt: string;
  status: JobStatus;

  filename: string;
  targetLanguage: TargetLanguage;
  speakerHint: number | null;
  preferredVoices: string[];

  /** Stop after speaker detection and wait for a human verdict. */
  confirmSpeakers: boolean;
  speakersConfirmed: boolean;

  duration: number | null;
  sourceLanguage: string | null;
  separationMethod: string | null;
  separationDegraded: boolean;

  stages: Stage[];
  segments: Segment[];
  speakers: Speaker[];
  usage: Usage;
  metrics: Metrics;
  error: string | null;
}

export function emptyStages(): Stage[] {
  return STAGES.map((name) => ({
    name,
    status: 'pending' as StageStatus,
    startedAt: null,
    endedAt: null,
    duration: null,
    message: null,
    error: null,
    progress: null,
  }));
}

export function emptyUsage(): Usage {
  return {
    sttSeconds: 0,
    ttsCharacters: 0,
    translateInputTokens: 0,
    translateOutputTokens: 0,
    sttCost: 0,
    ttsCost: 0,
    translateCost: 0,
  };
}

export function emptyMetrics(): Metrics {
  return {
    medianDrift: null,
    maxDrift: null,
    segmentsOverSpeed: 0,
    segmentsTotal: 0,
    wallTime: null,
  };
}

export function totalCost(usage: Usage): number {
  return usage.sttCost + usage.ttsCost + usage.translateCost;
}

export function segmentDuration(segment: Segment): number {
  return Math.max(0, segment.end - segment.start);
}

export function findStage(job: Job, name: StageName): Stage {
  const stage = job.stages.find((s) => s.name === name);
  if (!stage) throw new Error(`unknown stage ${name}`);
  return stage;
}

export function findSpeaker(job: Job, id: string): Speaker | undefined {
  return job.speakers.find((s) => s.id === id);
}
