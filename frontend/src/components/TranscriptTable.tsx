import { useEffect, useRef, useState } from 'react'
import { patchSegment } from '../api/client'
import type { Job, Segment } from '../api/types'
import { formatTime } from './DualPlayer'

interface Props {
  job: Job
  currentTime: number
  busy: boolean
  onSeek: (time: number) => void
  onChanged: (job: Job) => void
}

export default function TranscriptTable({
  job,
  currentTime,
  busy,
  onSeek,
  onChanged,
}: Props) {
  const [editing, setEditing] = useState<number | null>(null)
  const [draft, setDraft] = useState('')
  const [follow, setFollow] = useState(true)
  const activeRef = useRef<HTMLDivElement | null>(null)

  const activeId = job.segments.find((s) => currentTime >= s.start && currentTime < s.end)?.id

  // Follow playback, but stop fighting the user the moment they start editing.
  useEffect(() => {
    if (follow && editing === null) {
      activeRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' })
    }
  }, [activeId, follow, editing])

  async function save(segment: Segment) {
    const text = draft.trim()
    setEditing(null)
    if (!text || text === segment.translated) return
    onChanged(await patchSegment(job.id, segment.id, text))
  }

  return (
    <section className="card flex min-h-0 flex-1 flex-col p-3">
      <div className="mb-2 flex shrink-0 flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold">Transcript</h3>
          <p className="text-xs text-[var(--color-muted)]">
            Click a time to jump there. Click a translation to edit it — only that
            line is re-recorded.
          </p>
        </div>
        <label className="flex shrink-0 items-center gap-2 text-xs text-[var(--color-muted)]">
          <input
            type="checkbox"
            checked={follow}
            onChange={(e) => setFollow(e.target.checked)}
            className="accent-[var(--color-accent)]"
          />
          Follow playback
        </label>
      </div>

      <div className="scroll-smooth-y min-h-0 flex-1 pr-1">
        {job.segments.map((segment) => {
          const speaker = job.speakers.find((s) => s.id === segment.speaker)
          const active = segment.id === activeId
          const trimmed = (segment.drift ?? 0) > 0.2
          const early = segment.ends_early ?? 0
          const speed = segment.atempo ?? 1

          return (
            <div
              key={segment.id}
              ref={active ? activeRef : undefined}
              className={`mb-1 grid grid-cols-[4.5rem_1fr_1fr] items-start gap-3 rounded-lg px-3 py-2 text-sm transition ${
                active
                  ? 'bg-[var(--color-accent-soft)] ring-1 ring-[var(--color-accent)]/20'
                  : 'hover:bg-[var(--color-subtle)]'
              }`}
            >
              <button
                onClick={() => onSeek(segment.start)}
                className="focusable text-left text-xs tabular-nums text-[var(--color-muted)] hover:text-[var(--color-accent)]"
              >
                {formatTime(segment.start)}
                <span
                  className="mt-1 block h-1 w-8 rounded-full"
                  style={{ backgroundColor: speaker?.color ?? '#98a2b3' }}
                  title={speaker?.label}
                />
              </button>

              <div className="min-w-0 text-[var(--color-muted)]">{segment.text}</div>

              <div className="min-w-0">
                {editing === segment.id ? (
                  <textarea
                    autoFocus
                    value={draft}
                    disabled={busy}
                    onChange={(e) => setDraft(e.target.value)}
                    onBlur={() => void save(segment)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.shiftKey) {
                        e.preventDefault()
                        void save(segment)
                      }
                      if (e.key === 'Escape') setEditing(null)
                    }}
                    className="focusable w-full rounded-md border border-[var(--color-accent)] bg-white px-2 py-1"
                    rows={2}
                  />
                ) : (
                  <button
                    onClick={() => {
                      setEditing(segment.id)
                      setDraft(segment.translated ?? '')
                    }}
                    className="focusable w-full text-left hover:text-[var(--color-accent)]"
                  >
                    {segment.translated || (
                      <span className="text-[var(--color-faint)]">—</span>
                    )}
                  </button>
                )}

                <div className="mt-1 flex flex-wrap gap-2 text-[11px]">
                  {segment.edited && (
                    <span className="text-[var(--color-accent)]">edited</span>
                  )}
                  {early > 0.15 && (
                    <span
                      className="text-[var(--color-bad)]"
                      title="The dub stops while the speaker is still talking"
                    >
                      ends {early.toFixed(2)}s early
                    </span>
                  )}
                  {trimmed && (
                    <span
                      className="text-[var(--color-warn)]"
                      title="Too long for this speaker's turn, so the tail was cut"
                    >
                      {segment.drift?.toFixed(2)}s trimmed
                    </span>
                  )}
                  {speed > 1.15 && (
                    <span className="text-[var(--color-warn)]" title="Spoken faster to fit the turn">
                      {speed.toFixed(2)}× faster
                    </span>
                  )}
                  {speed < 0.95 && (
                    <span
                      className="text-[var(--color-muted)]"
                      title="Spoken slower to fill the turn, rather than ending early"
                    >
                      {speed.toFixed(2)}× slower
                    </span>
                  )}
                </div>
              </div>
            </div>
          )
        })}
      </div>
    </section>
  )
}
