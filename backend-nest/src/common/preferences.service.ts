import { Injectable } from '@nestjs/common';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { loadConfig } from '../config/configuration';
import { StoreService } from './store.service';

const MAX_RECENT = 24;

export interface RecentUse {
  count: number;
  at: string;
}

export interface Preferences {
  favorites: string[];
  recent: Record<string, RecentUse>;
}

/**
 * Voice favourites and usage history.
 *
 * These belong to the person, not to any one video, so they live in a single
 * file beside the jobs rather than inside one of them.
 */
@Injectable()
export class PreferencesService {
  private readonly config = loadConfig();

  constructor(private readonly store: StoreService) {}

  private get path(): string {
    return join(this.config.dataRoot, 'preferences.json');
  }

  load(): Preferences {
    if (!existsSync(this.path)) return { favorites: [], recent: {} };
    try {
      const parsed = JSON.parse(readFileSync(this.path, 'utf-8')) as Partial<Preferences>;
      return { favorites: parsed.favorites ?? [], recent: parsed.recent ?? {} };
    } catch {
      return { favorites: [], recent: {} };
    }
  }

  private save(preferences: Preferences): void {
    this.store.writeJsonAtomic(this.path, preferences);
  }

  setFavorite(voiceId: string, favorite: boolean): Preferences {
    const preferences = this.load();
    preferences.favorites = preferences.favorites.filter((id) => id !== voiceId);
    if (favorite) preferences.favorites.unshift(voiceId);
    this.save(preferences);
    return preferences;
  }

  /** Note that these voices were just used, for the "recently used" sort. */
  recordUsage(voiceIds: string[]): void {
    const ids = voiceIds.filter(Boolean);
    if (!ids.length) return;

    const preferences = this.load();
    const now = new Date().toISOString();

    for (const id of ids) {
      const existing = preferences.recent[id];
      preferences.recent[id] = {
        count: (existing?.count ?? 0) + 1,
        at: now,
      };
    }

    // Keep the file from growing without bound; oldest entries fall off.
    const entries = Object.entries(preferences.recent);
    if (entries.length > MAX_RECENT) {
      preferences.recent = Object.fromEntries(
        entries.sort((a, b) => b[1].at.localeCompare(a[1].at)).slice(0, MAX_RECENT),
      );
    }

    this.save(preferences);
  }
}
