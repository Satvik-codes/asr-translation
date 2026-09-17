import { Injectable } from '@nestjs/common';

import { loadConfig } from '../config/configuration';
import { PreferencesService } from '../common/preferences.service';
import { Speaker, TargetLanguage } from '../common/models';

const VOICES_URL = 'https://api.elevenlabs.io/v1/voices';

export interface Voice {
  voiceId: string;
  name: string;
  gender: string;
  accent: string;
  age: string;
  useCase: string;
  description: string;
  category: string;
  previewUrl: string | null;
}

export interface CatalogVoice extends Voice {
  favorite: boolean;
  lastUsed: string | null;
  useCount: number;
}

/**
 * Used only if the account's voice list cannot be fetched. These are
 * long-standing ElevenLabs premade voices; all work with the multilingual
 * models.
 */
const FALLBACK_VOICES: Voice[] = [
  ['pNInz6obpgDQGcFmaJgB', 'Adam', 'male', 'american'],
  ['onwK4e9ZLuTAKqWW03F9', 'Daniel', 'male', 'british'],
  ['TX3LPaxmHKxFdv7VOQHJ', 'Liam', 'male', 'american'],
  ['JBFqnCBsd6RMkjVDRZzb', 'George', 'male', 'british'],
  ['N2lVS1w4EtoT3dr4eOWO', 'Callum', 'male', 'transatlantic'],
  ['21m00Tcm4TlvDq8ikWAM', 'Rachel', 'female', 'american'],
  ['XB0fDUnXU5powFXDhCwa', 'Charlotte', 'female', 'swedish'],
  ['Xb7hH8MSUJpSbSDYk0k2', 'Alice', 'female', 'british'],
  ['pFZP5JQG7iQjIQuC4Bku', 'Lily', 'female', 'british'],
  ['XrExE9yKIg1WjnnlVkGX', 'Matilda', 'female', 'american'],
].map(([voiceId, name, gender, accent]) => ({
  voiceId,
  name,
  gender,
  accent,
  age: '',
  useCase: '',
  description: '',
  category: 'premade',
  previewUrl: null,
}));

@Injectable()
export class VoicesService {
  private readonly config = loadConfig();
  private cache: Voice[] | null = null;

  constructor(private readonly preferences: PreferencesService) {}

  /** The account's own voice list, so assignment adapts to what is available. */
  async fetchVoices(force = false): Promise<Voice[]> {
    if (this.cache && !force) return this.cache;
    if (!this.config.elevenLabsApiKey) {
      this.cache = [...FALLBACK_VOICES];
      return this.cache;
    }

    try {
      const response = await fetch(VOICES_URL, {
        headers: { 'xi-api-key': this.config.elevenLabsApiKey },
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) throw new Error(String(response.status));

      const body = (await response.json()) as {
        voices?: Array<Record<string, any>>;
      };
      const voices = (body.voices ?? []).map((v): Voice => {
        const labels = (v.labels ?? {}) as Record<string, string>;
        return {
          voiceId: v.voice_id,
          name: v.name,
          gender: (labels.gender ?? '').toLowerCase() || 'unknown',
          accent: (labels.accent ?? '').toLowerCase(),
          age: (labels.age ?? '').toLowerCase(),
          useCase: (labels.use_case ?? '').toLowerCase(),
          description: (labels.description ?? '').toLowerCase(),
          category: v.category ?? 'premade',
          previewUrl: v.preview_url ?? null,
        };
      });
      this.cache = voices.length ? voices : [...FALLBACK_VOICES];
    } catch {
      this.cache = [...FALLBACK_VOICES];
    }

    return this.cache;
  }

  /** The voice list the browser renders, merged with the user's own history. */
  async catalog(): Promise<CatalogVoice[]> {
    const preferences = this.preferences.load();
    const favorites = new Set(preferences.favorites);
    const voices = await this.fetchVoices();

    return voices.map((voice) => {
      const history = preferences.recent[voice.voiceId];
      return {
        ...voice,
        favorite: favorites.has(voice.voiceId),
        lastUsed: history?.at ?? null,
        useCount: history?.count ?? 0,
      };
    });
  }

  /** Voices for a gender, Indian-accented first when dubbing into Hindi. */
  async pool(gender: string, targetLanguage: TargetLanguage): Promise<Voice[]> {
    const voices = await this.fetchVoices();
    let matching = voices.filter((v) => v.gender === gender);
    if (!matching.length) {
      matching = voices.filter((v) => v.gender === 'unknown');
      if (!matching.length) matching = voices;
    }

    if (targetLanguage === 'hi') {
      const indian = matching.filter((v) => v.accent.includes('indian'));
      return [...indian, ...matching.filter((v) => !indian.includes(v))];
    }
    return matching;
  }

  /**
   * Give every speaker a gender-matched voice, and never repeat one.
   *
   * Two male speakers must still sound different or the dub is unfollowable,
   * so already-taken voices are skipped even within the same gender pool.
   */
  async assignVoices(
    speakers: Speaker[],
    targetLanguage: TargetLanguage,
    preferredVoices: string[] = [],
  ): Promise<void> {
    const all = await this.fetchVoices();
    const byId = new Map(all.map((v) => [v.voiceId, v]));
    const taken = new Set<string>();

    // Pinned choices, in speaker order, win before anything is auto-assigned.
    preferredVoices.forEach((voiceId, index) => {
      const speaker = speakers[index];
      const voice = byId.get(voiceId);
      if (!speaker || !voice || taken.has(voiceId)) return;
      speaker.voiceId = voice.voiceId;
      speaker.voiceName = voice.name;
      speaker.overridden = true;
      taken.add(voice.voiceId);
    });

    for (const speaker of speakers) {
      if (speaker.overridden && speaker.voiceId) {
        taken.add(speaker.voiceId);
      }
    }

    for (const speaker of speakers) {
      if (speaker.overridden && speaker.voiceId) continue;

      const gender = speaker.gender === 'unknown' ? 'male' : speaker.gender;
      const candidates = await this.pool(gender, targetLanguage);

      let choice = candidates.find((v) => !taken.has(v.voiceId));
      // Every voice of that gender is used; fall back to any unused voice.
      if (!choice) choice = all.find((v) => !taken.has(v.voiceId));
      if (!choice) choice = candidates[0] ?? all[0] ?? FALLBACK_VOICES[0];

      speaker.voiceId = choice.voiceId;
      speaker.voiceName = choice.name;
      taken.add(choice.voiceId);
    }
  }
}
