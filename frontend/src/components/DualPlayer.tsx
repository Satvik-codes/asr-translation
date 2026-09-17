import { mediaUrl } from '../api/client'
import type { Job } from '../api/types'

export function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds)) return '0:00'
  const m = Math.floor(seconds / 60)
  const s = Math.floor(seconds % 60)
  return `${m}:${s.toString().padStart(2, '0')}`
}

interface Props {
  job: Job
  players: ReturnType<typeof import('../hooks/useSyncedPlayers').useSyncedPlayers>
  busy: boolean
  stageLabel?: string
}

export default function DualPlayer({ job, players, busy, stageLabel }: Props) {
  const {
    originalRef,
    dubbedRef,
    playing,
    currentTime,
    duration,
    activeTrack,
    setActiveTrack,
    seek,
    toggle,
    onTimeUpdate,
    onLoadedMetadata,
    setPlaying,
  } = players

  const total = duration || job.duration || 0

  return (
    <section className="flex min-h-0 flex-col gap-2">
      <div className="grid min-h-0 flex-1 gap-3 lg:grid-cols-2">
        <Pane
          title="Original"
          subtitle={job.source_language ?? 'source'}
          audible={activeTrack === 'original'}
          onSelect={() => setActiveTrack('original')}
        >
          <video
            ref={originalRef}
            src={mediaUrl(job.id, 'original')}
            className="h-full w-full rounded-md bg-black object-contain"
            playsInline
            muted={activeTrack !== 'original'}
            onPause={() => setPlaying(false)}
          />
        </Pane>

        <Pane
          title="Dubbed"
          subtitle={job.target_language === 'hi' ? 'Hindi' : 'English'}
          audible={activeTrack === 'dubbed'}
          onSelect={() => setActiveTrack('dubbed')}
          overlay={busy ? stageLabel ?? 'Re-rendering…' : undefined}
        >
          <video
            ref={dubbedRef}
            // Cache-buster so a re-dub actually shows rather than replaying the
            // browser's copy of the previous render.
            src={`${mediaUrl(job.id, 'dubbed')}?v=${job.metrics.wall_time ?? 0}`}
            className="h-full w-full rounded-md bg-black object-contain"
            playsInline
            muted={activeTrack !== 'dubbed'}
            onTimeUpdate={onTimeUpdate}
            onLoadedMetadata={onLoadedMetadata}
            onPause={() => setPlaying(false)}
            onPlay={() => setPlaying(true)}
          />
        </Pane>
      </div>

      <div className="card flex shrink-0 items-center gap-3 px-3 py-2">
        <button
          onClick={toggle}
          className="focusable flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[var(--color-accent)] text-white transition hover:opacity-90"
          aria-label={playing ? 'Pause' : 'Play'}
        >
          {playing ? '❚❚' : '▶'}
        </button>

        <span className="shrink-0 text-xs tabular-nums text-[var(--color-muted)]">
          {formatTime(currentTime)} / {formatTime(total)}
        </span>

        <input
          type="range"
          min={0}
          max={total || 1}
          step={0.01}
          value={Math.min(currentTime, total || 1)}
          onChange={(e) => seek(Number(e.target.value))}
          className="focusable w-full accent-[var(--color-accent)]"
          aria-label="Seek"
        />
      </div>
    </section>
  )
}

function Pane({
  title,
  subtitle,
  audible,
  onSelect,
  overlay,
  children,
}: {
  title: string
  subtitle: string
  audible: boolean
  onSelect: () => void
  overlay?: string
  children: React.ReactNode
}) {
  return (
    <div
      className={`card flex min-h-0 flex-col p-2 transition ${
        audible ? 'border-[var(--color-accent)]' : ''
      }`}
    >
      <div className="mb-1.5 flex shrink-0 items-center justify-between gap-2">
        <div className="min-w-0">
          <span className="text-sm font-semibold">{title}</span>
          <span className="ml-1.5 text-xs text-[var(--color-muted)]">{subtitle}</span>
        </div>

        {/* Doubles as the mute control - only one track is audible at a time,
            and clicking the muted one moves the sound here. */}
        <button
          onClick={onSelect}
          aria-pressed={audible}
          title={audible ? 'You are hearing this track' : `Listen to the ${title.toLowerCase()}`}
          className={`focusable shrink-0 rounded-full px-3 py-1 text-xs font-semibold transition ${
            audible
              ? 'bg-[var(--color-accent)] text-white'
              : 'border border-[var(--color-line-strong)] bg-white text-[var(--color-ink)] hover:border-[var(--color-accent)] hover:text-[var(--color-accent)]'
          }`}
        >
          {audible ? '🔊 Listening' : '🔇 Click to listen'}
        </button>
      </div>

      <div className="relative min-h-0 flex-1">
        {children}
        {overlay && (
          <div className="absolute inset-0 flex items-center justify-center rounded-md bg-black/55">
            <span className="flex items-center gap-2 rounded-full bg-white px-3 py-1.5 text-xs font-medium">
              <span className="h-2 w-2 animate-pulse rounded-full bg-[var(--color-accent)]" />
              {overlay}
            </span>
          </div>
        )}
      </div>
    </div>
  )
}
