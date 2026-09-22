import { useCallback, useEffect, useRef, useState } from 'react'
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
  /** The speaker-turn ribbon, shown under the players and kept in fullscreen. */
  timeline: React.ReactNode
}

export default function DualPlayer({ job, players, busy, stageLabel, timeline }: Props) {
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

  const [theatre, setTheatre] = useState(false)
  const shellRef = useRef<HTMLElement | null>(null)
  const total = duration || job.duration || 0

  const enter = useCallback(() => {
    setTheatre(true)
    // Ask for real fullscreen too, so the browser chrome goes as well. The CSS
    // overlay is what actually lays the view out, so a refusal here (iOS, or a
    // permissions policy) still leaves a working fullscreen.
    void shellRef.current?.requestFullscreen?.().catch(() => undefined)
  }, [])

  const exit = useCallback(() => {
    setTheatre(false)
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined)
  }, [])

  useEffect(() => {
    // Leaving fullscreen by Escape or the browser's own control has to collapse
    // the overlay too, or the page is left stuck behind a black screen.
    const onChange = () => {
      if (!document.fullscreenElement) setTheatre(false)
    }
    document.addEventListener('fullscreenchange', onChange)
    return () => document.removeEventListener('fullscreenchange', onChange)
  }, [])

  return (
    <section
      ref={shellRef}
      className={
        theatre
          ? 'fixed inset-0 z-50 flex flex-col gap-2 bg-black p-3'
          : 'flex min-h-0 flex-col gap-2'
      }
    >
      <div
        className={`grid min-h-0 flex-1 gap-3 ${theatre ? 'grid-cols-1' : 'lg:grid-cols-2'}`}
      >
        {/* Hidden rather than unmounted in theatre mode: the element keeps
            playing in step, so leaving fullscreen does not reload or re-seek it. */}
        <Pane
          title="Original"
          subtitle={job.source_language ?? 'source'}
          audible={activeTrack === 'original'}
          onSelect={() => setActiveTrack('original')}
          hidden={theatre}
          dark={theatre}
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
          dark={theatre}
          action={
            <button
              onClick={theatre ? exit : enter}
              title={theatre ? 'Exit fullscreen (Esc)' : 'Fullscreen'}
              className={`focusable shrink-0 rounded-full px-2.5 py-1 text-xs font-medium transition ${
                theatre
                  ? 'bg-white/15 text-white hover:bg-white/25'
                  : 'border border-[var(--color-line-strong)] bg-white text-[var(--color-ink)] hover:border-[var(--color-accent)] hover:text-[var(--color-accent)]'
              }`}
            >
              {theatre ? '✕ Exit' : '⛶ Fullscreen'}
            </button>
          }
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

      <div
        className={`flex shrink-0 items-center gap-3 rounded-xl px-3 py-2 ${
          theatre ? 'bg-white/10' : 'card'
        }`}
      >
        <button
          onClick={toggle}
          className="focusable flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[var(--color-accent)] text-white transition hover:opacity-90"
          aria-label={playing ? 'Pause' : 'Play'}
        >
          {playing ? '❚❚' : '▶'}
        </button>

        <span
          className={`shrink-0 text-xs tabular-nums ${
            theatre ? 'text-white/70' : 'text-[var(--color-muted)]'
          }`}
        >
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

      {/* Who speaks when, directly under the video in both modes. */}
      <div className="shrink-0">{timeline}</div>
    </section>
  )
}

function Pane({
  title,
  subtitle,
  audible,
  onSelect,
  overlay,
  action,
  hidden,
  dark,
  children,
}: {
  title: string
  subtitle: string
  audible: boolean
  onSelect: () => void
  overlay?: string
  action?: React.ReactNode
  hidden?: boolean
  dark?: boolean
  children: React.ReactNode
}) {
  return (
    <div
      className={`flex min-h-0 flex-col p-2 transition ${hidden ? 'hidden' : ''} ${
        dark
          ? 'rounded-xl border border-white/10'
          : `card ${audible ? 'border-[var(--color-accent)]' : ''}`
      }`}
    >
      <div className="mb-1.5 flex shrink-0 items-center justify-between gap-2">
        <div className="min-w-0">
          <span className={`text-sm font-semibold ${dark ? 'text-white' : ''}`}>
            {title}
          </span>
          <span
            className={`ml-1.5 text-xs ${dark ? 'text-white/60' : 'text-[var(--color-muted)]'}`}
          >
            {subtitle}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {/* Doubles as the mute control - only one track is audible at a time,
              and clicking the muted one moves the sound here. */}
          <button
            onClick={onSelect}
            aria-pressed={audible}
            title={audible ? 'You are hearing this track' : `Listen to the ${title.toLowerCase()}`}
            className={`focusable shrink-0 rounded-full px-3 py-1 text-xs font-semibold transition ${
              audible
                ? 'bg-[var(--color-accent)] text-white'
                : dark
                  ? 'bg-white/15 text-white hover:bg-white/25'
                  : 'border border-[var(--color-line-strong)] bg-white text-[var(--color-ink)] hover:border-[var(--color-accent)] hover:text-[var(--color-accent)]'
            }`}
          >
            {audible ? '🔊 Listening' : '🔇 Click to listen'}
          </button>
          {action}
        </div>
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
