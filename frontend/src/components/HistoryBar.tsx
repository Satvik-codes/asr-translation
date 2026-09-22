import { useEffect, useState } from 'react'
import { getJobs } from '../api/client'
import { forget, list, reconcile, type HistoryEntry } from '../history'
import { formatTime } from './DualPlayer'

interface Props {
  /** `strip` sits under the review screen; `grid` is the home page section. */
  variant: 'strip' | 'grid'
  currentJobId?: string | null
  onOpen: (jobId: string) => void
}

/**
 * Previously dubbed videos, from this browser's own history.
 *
 * Reconciled against the backend on mount so an entry whose job has been
 * deleted disappears instead of opening onto a 404.
 */
export default function HistoryBar({ variant, currentJobId, onOpen }: Props) {
  const [entries, setEntries] = useState<HistoryEntry[]>(() => list())
  const [checked, setChecked] = useState(false)

  useEffect(() => {
    getJobs()
      .then((jobs) => setEntries(reconcile(jobs.map((j) => j.id))))
      .catch(() => setEntries(list()))
      .finally(() => setChecked(true))
  }, [currentJobId])

  if (!entries.length) {
    // The strip still renders something: the shell reserves a sliver of the
    // viewport for it, and an unexplained empty band is worse than a line
    // saying what will appear there.
    if (variant === 'strip') {
      return (
        <section className="card px-3 py-2.5">
          <span className="text-xs text-[var(--color-muted)]">
            Previous videos will be kept here, on this browser.
          </span>
        </section>
      )
    }
    if (!checked) return null
    return (
      <section className="card p-6 text-center">
        <p className="text-sm text-[var(--color-muted)]">
          No dubbed videos yet. The ones you make will be kept here, on this
          browser.
        </p>
      </section>
    )
  }

  const card = (entry: HistoryEntry) => {
    const active = entry.id === currentJobId
    return (
      <div
        key={entry.id}
        className={`group relative shrink-0 overflow-hidden rounded-lg border transition ${
          active
            ? 'border-[var(--color-accent)] ring-1 ring-[var(--color-accent)]/25'
            : 'border-[var(--color-line)] hover:border-[var(--color-accent)]'
        } ${variant === 'strip' ? 'w-40' : 'w-full'}`}
      >
        <button
          onClick={() => onOpen(entry.id)}
          className="focusable block w-full text-left"
          title={entry.filename}
        >
          <div className="aspect-video w-full bg-[var(--color-subtle)]">
            {entry.thumbnail ? (
              <img
                src={entry.thumbnail}
                alt=""
                className="h-full w-full object-cover"
              />
            ) : (
              <div className="flex h-full items-center justify-center text-xs text-[var(--color-faint)]">
                no preview
              </div>
            )}
          </div>

          <div className="bg-white px-2 py-1.5">
            <div className="truncate text-xs font-medium">{entry.filename}</div>
            <div className="truncate text-[11px] text-[var(--color-muted)]">
              {entry.targetLanguage === 'hi' ? 'Hindi' : 'English'}
              {entry.duration ? ` · ${formatTime(entry.duration)}` : ''}
              {entry.speakerCount ? ` · ${entry.speakerCount} speakers` : ''}
            </div>
          </div>
        </button>

        <button
          onClick={() => setEntries(forget(entry.id))}
          title="Remove from history (the video itself is kept)"
          className="focusable absolute right-1 top-1 hidden h-5 w-5 items-center justify-center rounded bg-black/55 text-xs text-white group-hover:flex"
        >
          ×
        </button>
      </div>
    )
  }

  if (variant === 'grid') {
    return (
      <section className="card p-4">
        <h3 className="text-sm font-semibold">Old videos</h3>
        <p className="mb-3 mt-1 text-xs text-[var(--color-muted)]">
          Kept on this browser. Open one to see its dub, transcript and timings
          again.
        </p>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4">
          {entries.map(card)}
        </div>
      </section>
    )
  }

  return (
    <section className="card shrink-0 px-3 py-2">
      <div className="mb-1.5 flex items-baseline justify-between">
        <h3 className="text-xs font-semibold">Previous videos</h3>
        <span className="text-[11px] text-[var(--color-faint)]">
          {entries.length} kept on this browser
        </span>
      </div>
      <div className="flex gap-2 overflow-x-auto pb-1">{entries.map(card)}</div>
    </section>
  )
}
