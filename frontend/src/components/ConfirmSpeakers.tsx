import { useEffect, useMemo, useRef, useState } from 'react'
import { confirmSpeakers, getVoices, speakerSampleUrl } from '../api/client'
import type { Job, Voice } from '../api/types'
import { formatTime } from './DualPlayer'

interface Props {
  job: Job
  onConfirmed: (job: Job) => void
}

/**
 * The gate before anything is synthesized.
 *
 * Automatic gender detection is reliable on ordinary recorded speech and
 * unreliable on synthetic or heavily processed voices, where pitch and formants
 * both stop tracking the speaker. Rather than pretend otherwise, the pipeline
 * stops here and asks - while correcting a speaker is still free, because no
 * voiceover has been paid for or rendered yet.
 */
export default function ConfirmSpeakers({ job, onConfirmed }: Props) {
  const [choices, setChoices] = useState(() =>
    Object.fromEntries(
      job.speakers.map((s) => [s.id, { gender: s.gender, voice_id: s.voice_id ?? '' }]),
    ),
  )
  const [voices, setVoices] = useState<Voice[]>([])
  const [playing, setPlaying] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const audioRef = useRef<HTMLAudioElement | null>(null)

  useEffect(() => {
    getVoices()
      .then(setVoices)
      .catch(() => setVoices([]))
    return () => audioRef.current?.pause()
  }, [])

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

  function playSample(speakerId: string) {
    audioRef.current?.pause()
    if (playing === speakerId) {
      setPlaying(null)
      return
    }
    const audio = new Audio(speakerSampleUrl(job.id, speakerId))
    audioRef.current = audio
    audio.onended = () => setPlaying(null)
    setPlaying(speakerId)
    void audio.play().catch(() => setPlaying(null))
  }

  async function submit() {
    setBusy(true)
    setError(null)
    try {
      onConfirmed(
        await confirmSpeakers(
          job.id,
          job.speakers.map((s) => ({
            id: s.id,
            gender: choices[s.id].gender,
            voice_id: choices[s.id].voice_id || undefined,
          })),
        ),
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setBusy(false)
    }
  }

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto w-full max-w-3xl px-4 py-8">
        <h2 className="text-xl font-semibold tracking-tight">Who is speaking?</h2>
        <p className="mt-1 text-sm text-[var(--color-muted)]">
          Listen to each speaker and set their gender before the voiceover is made.
          Nothing has been generated yet, so changing anything here is free.
        </p>

        <div className="mt-6 space-y-3">
          {job.speakers.map((speaker) => {
            const choice = choices[speaker.id]
            const pool = sorted.filter(
              (v) =>
                choice.gender === 'unknown' ||
                v.gender === choice.gender ||
                v.gender === 'unknown',
            )
            const disagrees = choice.gender !== speaker.gender

            return (
              <div
                key={speaker.id}
                className="card p-4"
                style={{ borderLeft: `3px solid ${speaker.color}` }}
              >
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <div className="font-medium">{speaker.label}</div>
                    <div className="text-xs text-[var(--color-muted)]">
                      first speaks at {formatTime(speaker.sample_start ?? 0)} ·{' '}
                      {formatTime(speaker.talk_time)} total · {speaker.segment_count} turns
                    </div>
                  </div>

                  <button
                    onClick={() => playSample(speaker.id)}
                    className="focusable rounded-lg border border-[var(--color-line-strong)] bg-white px-3 py-2 text-sm font-medium transition hover:border-[var(--color-accent)] hover:text-[var(--color-accent)]"
                  >
                    {playing === speaker.id ? '■ Stop' : '▶ Listen'}
                  </button>
                </div>

                <div className="mt-3 flex flex-wrap items-end gap-3">
                  <div>
                    <span className="mb-1 block text-xs text-[var(--color-muted)]">
                      Gender
                    </span>
                    <div className="flex overflow-hidden rounded-lg border border-[var(--color-line)]">
                      {(['male', 'female'] as const).map((option) => (
                        <button
                          key={option}
                          onClick={() =>
                            setChoices((prev) => ({
                              ...prev,
                              [speaker.id]: { ...prev[speaker.id], gender: option, voice_id: '' },
                            }))
                          }
                          className={`focusable px-4 py-2 text-sm font-medium capitalize transition ${
                            choice.gender === option
                              ? 'bg-[var(--color-accent)] text-white'
                              : 'bg-white text-[var(--color-muted)] hover:bg-[var(--color-subtle)]'
                          }`}
                        >
                          {option}
                        </button>
                      ))}
                    </div>
                  </div>

                  <label className="min-w-48 flex-1">
                    <span className="mb-1 block text-xs text-[var(--color-muted)]">
                      Voice (optional)
                    </span>
                    <select
                      value={choice.voice_id}
                      onChange={(e) =>
                        setChoices((prev) => ({
                          ...prev,
                          [speaker.id]: { ...prev[speaker.id], voice_id: e.target.value },
                        }))
                      }
                      className="focusable w-full rounded-lg border border-[var(--color-line)] bg-white px-2 py-2 text-sm"
                    >
                      <option value="">Pick automatically</option>
                      {pool.map((voice) => (
                        <option key={voice.voice_id} value={voice.voice_id}>
                          {voice.favorite ? '★ ' : ''}
                          {voice.name}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>

                <p className="mt-2 text-xs text-[var(--color-faint)]">
                  {disagrees
                    ? `Detector guessed ${speaker.gender} — you changed it.`
                    : `Detected ${speaker.gender} (${(speaker.gender_confidence * 100).toFixed(0)}% confident${
                        speaker.median_f0 ? `, ${speaker.median_f0} Hz` : ''
                      }).`}
                </p>
              </div>
            )
          })}
        </div>

        {error && (
          <div className="mt-4 rounded-lg border border-[var(--color-bad)]/30 bg-[var(--color-bad-soft)] px-4 py-3 text-sm text-[var(--color-bad)]">
            {error}
          </div>
        )}

        <button
          onClick={submit}
          disabled={busy}
          className="focusable mt-6 w-full rounded-lg bg-[var(--color-accent)] px-4 py-3 font-medium text-white transition hover:opacity-90 disabled:bg-[var(--color-line-strong)]"
        >
          {busy ? 'Starting…' : 'Looks right — generate the dub'}
        </button>
      </div>
    </div>
  )
}
