export type Gender = 'male' | 'female' | 'unknown'
export type StageStatus = 'pending' | 'running' | 'done' | 'error' | 'skipped'

export interface Word {
  text: string
  start: number | null
  end: number | null
  speaker_id: string | null
  logprob: number | null
}

export interface Segment {
  id: number
  start: number
  end: number
  speaker: string
  text: string
  language: string | null
  words: Word[]
  translated: string | null
  edited: boolean
  slot_end: number | null
  tts_duration: number | null
  speed: number | null
  atempo: number | null
  drift: number | null
  ends_early: number | null
}

export interface Speaker {
  id: string
  label: string
  gender: Gender
  gender_confidence: number
  median_f0: number | null
  talk_time: number
  segment_count: number
  color: string
  voice_id: string | null
  voice_name: string | null
  sample_start: number | null
  sample_end: number | null
  overridden: boolean
}

export interface Stage {
  name: string
  status: StageStatus
  started_at: string | null
  ended_at: string | null
  duration: number | null
  message: string | null
  error: string | null
  progress: number | null
}

export interface Usage {
  stt_seconds: number
  tts_characters: number
  translate_input_tokens: number
  translate_output_tokens: number
  stt_cost: number
  tts_cost: number
  translate_cost: number
}

export interface Metrics {
  median_drift: number | null
  max_drift: number | null
  segments_over_speed: number
  segments_total: number
  max_ends_early: number | null
  segments_ending_early: number
  wall_time: number | null
}

export interface Job {
  id: string
  created_at: string
  status: 'queued' | 'running' | 'awaiting_speakers' | 'done' | 'error'
  filename: string
  target_language: 'hi' | 'en'
  speaker_hint: number | null
  confirm_speakers: boolean
  speakers_confirmed: boolean
  preferred_voices: string[]
  duration: number | null
  source_language: string | null
  separation_method: string | null
  separation_degraded: boolean
  stages: Stage[]
  segments: Segment[]
  speakers: Speaker[]
  usage: Usage
  metrics: Metrics
  error: string | null
}

export interface Voice {
  voice_id: string
  name: string
  gender: string
  accent: string
  age: string
  use_case: string
  description: string
  category: string
  preview_url: string | null
  favorite: boolean
  last_used: string | null
  use_count: number
}

export type VoiceSort = 'recommended' | 'recent' | 'name' | 'gender'

export const VOICE_SORTS: { value: VoiceSort; label: string }[] = [
  { value: 'recommended', label: 'Favourites first' },
  { value: 'recent', label: 'Recently used' },
  { value: 'name', label: 'Name (A–Z)' },
  { value: 'gender', label: 'Gender' },
]

export const STAGE_LABELS: Record<string, string> = {
  ingest: 'Read video',
  extract: 'Extract audio',
  separate: 'Separate voices from music',
  transcribe: 'Transcribe & diarize',
  profile: 'Identify speakers',
  translate: 'Translate',
  assign: 'Assign voices',
  synthesize: 'Generate voiceover',
  assemble: 'Fit to timeline',
  mux: 'Render video',
}
