/**
 * The list of videos this browser has dubbed.
 *
 * Kept in localStorage rather than on the server, so the history belongs to the
 * person at this machine. Only the index lives here - a thumbnail, a name and a
 * date. The video, transcript and timings are still read from the backend by id
 * when an entry is opened, because they are far too large for a 5 MB quota.
 *
 * On load the index is reconciled against the jobs the backend still has, so an
 * entry whose job was deleted stops appearing, and a job made in another tab
 * shows up here too.
 */
import type { Job } from './api/types'

const KEY = 'asr-dubbing.history.v1'
const MAX_ENTRIES = 40

export interface HistoryEntry {
  id: string
  filename: string
  targetLanguage: 'hi' | 'en'
  createdAt: string
  /** Small JPEG data URL, or null if the frame could not be grabbed. */
  thumbnail: string | null
  duration: number | null
  speakerCount: number
  status: Job['status']
}

function read(): HistoryEntry[] {
  try {
    const raw = localStorage.getItem(KEY)
    return raw ? (JSON.parse(raw) as HistoryEntry[]) : []
  } catch {
    // Private windows and blocked site data both throw here; an empty history
    // is a fine outcome, a crashed page is not.
    return []
  }
}

function write(entries: HistoryEntry[]): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(entries.slice(0, MAX_ENTRIES)))
  } catch {
    // Most likely the quota, from thumbnails. Drop the oldest half and retry
    // once rather than losing the whole history.
    try {
      localStorage.setItem(
        KEY,
        JSON.stringify(entries.slice(0, Math.floor(MAX_ENTRIES / 2))),
      )
    } catch {
      /* give up quietly - history is a convenience, not the product */
    }
  }
}

export function list(): HistoryEntry[] {
  return read().sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}

/** Add or refresh this job's entry, keeping any thumbnail already captured. */
export function remember(job: Job, thumbnail?: string | null): void {
  const entries = read()
  const existing = entries.find((e) => e.id === job.id)

  const entry: HistoryEntry = {
    id: job.id,
    filename: job.filename,
    targetLanguage: job.target_language,
    createdAt: job.created_at,
    thumbnail: thumbnail ?? existing?.thumbnail ?? null,
    duration: job.duration,
    speakerCount: job.speakers.length,
    status: job.status,
  }

  write([entry, ...entries.filter((e) => e.id !== job.id)])
}

export function forget(id: string): HistoryEntry[] {
  const remaining = read().filter((e) => e.id !== id)
  write(remaining)
  return remaining
}

/** Drop entries whose job no longer exists on the backend. */
export function reconcile(serverJobIds: string[]): HistoryEntry[] {
  const known = new Set(serverJobIds)
  const remaining = read().filter((e) => known.has(e.id))
  write(remaining)
  return remaining.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}

/**
 * Grab a still from a playing video element for the history thumbnail.
 *
 * Returns null rather than throwing: a missing thumbnail is cosmetic, and the
 * element may not have decoded a frame yet.
 */
export function captureThumbnail(video: HTMLVideoElement): string | null {
  if (!video.videoWidth || video.readyState < 2) return null
  try {
    const canvas = document.createElement('canvas')
    canvas.width = 160
    canvas.height = Math.max(
      1,
      Math.round((video.videoHeight / video.videoWidth) * 160),
    )
    const context = canvas.getContext('2d')
    if (!context) return null
    context.drawImage(video, 0, 0, canvas.width, canvas.height)
    // Small and lossy on purpose - forty of these have to fit in localStorage.
    return canvas.toDataURL('image/jpeg', 0.6)
  } catch {
    return null
  }
}
