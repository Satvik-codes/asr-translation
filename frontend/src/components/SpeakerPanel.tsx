import { useEffect, useMemo, useState } from 'react'
import { getVoices, patchSpeaker } from '../api/client'
import type { Job, Speaker, Voice } from '../api/types'
import { formatTime } from './DualPlayer'

interface Props {
  job: Job
  busy: boolean
  onChanged: (job: Job) => void
  onPlaySample: (start: number, end: number) => void
}

type Pending = {
  speaker: Speaker
  patch: { gender?: string; voice_id?: string }
  summary: string
}

export default function SpeakerPanel({ job, busy, onChanged, onPlaySample }: Props) {
  const [voices, setVoices] = useState<Voice[]>([])
  const [pending, setPending] = useState<Pending | null>(null)

  useEffect(() => {
    getVoices()
      .then(setVoices)
      .catch(() => setVoices([]))
  }, [])

  // Favourites first inside each dropdown, matching the homepage browser.
  const sorted = useMemo(
    () =>
      [...voices].sort(
        (a, b) =>
          Number(b.favorite) - Number(a.favorite) ||
          (b.last_used ?? '').localeCompare(a.last_used ?? '') ||
          a.name.localeCompare(b.name),
      ),
    [voices],
  )

  async function confirm() {
    if (!pending) return
    const { speaker, patch } = pending
    setPending(null)
    onChanged(await patchSpeaker(job.id, speaker.id, patch))
  }

  const lineCount = (speaker: Speaker) =>
    job.segments.filter((s) => s.speaker === speaker.id).length

  return (
    <section className="flex min-h-0 flex-col">
      <header className="mb-2 shrink-0">
        <h3 className="text-sm font-semibold">Speakers</h3>
        <p className="text-xs text-[var(--color-muted)]">
          Numbered in the order they first speak. Changing a voice or gender
          re-records only that speaker&rsquo;s lines.
        </p>
      </header>

      <div className="grid min-h-0 flex-1 gap-2 overflow-y-auto pr-1 sm:grid-cols-2 xl:grid-cols-3">
        {job.speakers.map((speaker) => {
          const pool = sorted.filter(
            (v) =>
              speaker.gender === 'unknown' ||
              v.gender === speaker.gender ||
              v.gender === 'unknown',
          )
          const unsure = speaker.gender_confidence > 0 && speaker.gender_confidence < 0.7

          return (
            <div
              key={speaker.id}
              className="rounded-lg border border-[var(--color-line)] bg-[var(--color-subtle)] p-2.5"
              style={{ borderLeft: `3px solid ${speaker.color}` }}
            >
              <div className="flex items-baseline justify-between gap-2">
                <span className="text-sm font-medium">{speaker.label}</span>
                <span className="text-[11px] text-[var(--color-faint)]">
                  {formatTime(speaker.talk_time)} · {speaker.segment_count} turns
                </span>
              </div>

              <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px]">
                <span
                  className={`rounded-full px-1.5 py-0.5 ${
                    unsure
                      ? 'bg-[var(--color-warn-soft)] text-[var(--color-warn)]'
                      : 'bg-white text-[var(--color-muted)]'
                  }`}
                >
                  {speaker.overridden
                    ? 'set by you'
                    : `${(speaker.gender_confidence * 100).toFixed(0)}% sure`}
                </span>
                {speaker.median_f0 && (
                  <span className="text-[var(--color-faint)]">{speaker.median_f0} Hz</span>
                )}
              </div>

              <div className="mt-2 space-y-1.5">
                <select
                  value={speaker.gender}
                  disabled={busy}
                  onChange={(e) =>
                    setPending({
                      speaker,
                      patch: { gender: e.target.value },
                      summary: `change ${speaker.label} to ${e.target.value}`,
                    })
                  }
                  className="focusable w-full rounded-md border border-[var(--color-line)] bg-white px-2 py-1 text-xs disabled:opacity-50"
                >
                  <option value="male">Male</option>
                  <option value="female">Female</option>
                  <option value="unknown">Unknown</option>
                </select>

                <select
                  value={speaker.voice_id ?? ''}
                  disabled={busy || pool.length === 0}
                  onChange={(e) => {
                    const picked = pool.find((v) => v.voice_id === e.target.value)
                    setPending({
                      speaker,
                      patch: { voice_id: e.target.value },
                      summary: `switch ${speaker.label} to ${picked?.name ?? 'that voice'}`,
                    })
                  }}
                  className="focusable w-full rounded-md border border-[var(--color-line)] bg-white px-2 py-1 text-xs disabled:opacity-50"
                >
                  {speaker.voice_id && !pool.some((v) => v.voice_id === speaker.voice_id) && (
                    <option value={speaker.voice_id}>{speaker.voice_name}</option>
                  )}
                  {pool.map((voice) => (
                    <option key={voice.voice_id} value={voice.voice_id}>
                      {voice.favorite ? '★ ' : ''}
                      {voice.name}
                    </option>
                  ))}
                </select>

                {speaker.sample_start != null && speaker.sample_end != null && (
                  <button
                    onClick={() => onPlaySample(speaker.sample_start!, speaker.sample_end!)}
                    className="focusable w-full rounded-md border border-[var(--color-line)] bg-white px-2 py-1 text-[11px] text-[var(--color-muted)] transition hover:border-[var(--color-accent)] hover:text-[var(--color-accent)]"
                  >
                    ▶ Original voice
                  </button>
                )}
              </div>
            </div>
          )
        })}
      </div>

      {pending && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
          onClick={() => setPending(null)}
        >
          <div
            className="card w-full max-w-md p-5"
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
          >
            <h4 className="text-base font-semibold">
              Regenerate {pending.speaker.label}&rsquo;s voice?
            </h4>
            <p className="mt-2 text-sm text-[var(--color-muted)]">
              This will re-record{' '}
              <strong>
                {lineCount(pending.speaker)} line
                {lineCount(pending.speaker) === 1 ? '' : 's'}
              </strong>{' '}
              and render a new video. Everyone else&rsquo;s audio is reused, so only
              this speaker is charged for again.
            </p>
            <p className="mt-2 text-xs text-[var(--color-faint)]">
              You asked to {pending.summary}.
            </p>

            <div className="mt-5 flex justify-end gap-2">
              <button
                onClick={() => setPending(null)}
                className="focusable rounded-lg border border-[var(--color-line)] px-3 py-2 text-sm"
              >
                Cancel
              </button>
              <button
                onClick={() => void confirm()}
                className="focusable rounded-lg bg-[var(--color-accent)] px-3 py-2 text-sm font-medium text-white"
              >
                Yes, regenerate
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  )
}
