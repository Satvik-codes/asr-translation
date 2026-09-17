import type { Job } from '../api/types'

interface Props {
  job: Job
  currentTime: number
  onSeek: (time: number) => void
}

/**
 * The speaker detection made visible: one coloured block per turn across the
 * full width of the video. Interruptions show up here as blocks that butt
 * directly against each other, which is the quickest way to check the dub cut
 * where it should have.
 */
export default function SpeakerTimeline({ job, currentTime, onSeek }: Props) {
  const total = job.duration || 1
  const colorFor = (speakerId: string) =>
    job.speakers.find((s) => s.id === speakerId)?.color ?? '#98a2b3'

  return (
    <section className="card shrink-0 p-3">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">Who speaks when</h3>
        <div className="flex flex-wrap gap-3">
          {job.speakers.map((speaker) => (
            <span
              key={speaker.id}
              className="flex items-center gap-1.5 text-xs text-[var(--color-muted)]"
            >
              <span
                className="h-2.5 w-2.5 rounded-sm"
                style={{ backgroundColor: speaker.color }}
              />
              {speaker.label}
            </span>
          ))}
        </div>
      </div>

      <div
        className="relative h-9 w-full cursor-pointer overflow-hidden rounded-lg bg-[var(--color-subtle)]"
        onClick={(e) => {
          const rect = e.currentTarget.getBoundingClientRect()
          onSeek(((e.clientX - rect.left) / rect.width) * total)
        }}
      >
        {job.segments.map((segment) => (
          <div
            key={segment.id}
            title={`${
              job.speakers.find((s) => s.id === segment.speaker)?.label ?? segment.speaker
            }: ${segment.text.slice(0, 80)}`}
            className="absolute top-0 h-full opacity-85 transition hover:opacity-100"
            style={{
              left: `${(segment.start / total) * 100}%`,
              width: `${Math.max(0.25, ((segment.end - segment.start) / total) * 100)}%`,
              backgroundColor: colorFor(segment.speaker),
            }}
          />
        ))}

        <div
          className="pointer-events-none absolute top-0 h-full w-0.5 bg-[var(--color-ink)]"
          style={{ left: `${(currentTime / total) * 100}%` }}
        />
      </div>
    </section>
  )
}
