import { useCallback, useEffect, useRef, useState } from 'react'
import ConfirmSpeakers from './components/ConfirmSpeakers'
import HistoryBar from './components/HistoryBar'
import DualPlayer from './components/DualPlayer'
import MetricsPanel from './components/MetricsPanel'
import ProcessingStepper from './components/ProcessingStepper'
import SpeakerPanel from './components/SpeakerPanel'
import SpeakerTimeline from './components/SpeakerTimeline'
import TranscriptTable from './components/TranscriptTable'
import UploadPanel from './components/UploadPanel'
import { STAGE_LABELS } from './api/types'
import { captureThumbnail, remember } from './history'
import { useJob } from './hooks/useJob'
import { useSyncedPlayers } from './hooks/useSyncedPlayers'

export default function App() {
  // Keep the job id in the URL so a refresh mid-render doesn't lose the job.
  const [jobId, setJobId] = useState<string | null>(
    () => window.location.hash.replace('#', '') || null,
  )
  const { job, error, setJob, busy } = useJob(jobId)
  const players = useSyncedPlayers()
  const sampleTimer = useRef<number | null>(null)

  useEffect(() => {
    window.location.hash = jobId ?? ''
  }, [jobId])

  // A freshly opened job should play the dub - that is the thing worth hearing.
  const { setActiveTrack } = players
  useEffect(() => {
    if (jobId) setActiveTrack('dubbed')
  }, [jobId, setActiveTrack])

  // Keep this browser's history current. The thumbnail is grabbed from the
  // original video once it has decoded a frame; until then the entry is still
  // recorded, just without a preview.
  const originalVideo = players.originalRef.current
  useEffect(() => {
    if (!job || job.status === 'queued') return
    const grab = () =>
      remember(job, originalVideo ? captureThumbnail(originalVideo) : null)

    grab()
    // One retry after the element has had time to decode, for the common case
    // where the job lands before the video is ready.
    const timer = window.setTimeout(grab, 1500)
    return () => window.clearTimeout(timer)
  }, [job, originalVideo])

  const playSample = useCallback(
    (start: number, end: number) => {
      players.setActiveTrack('original')
      players.seek(start)
      players.play()
      if (sampleTimer.current) window.clearTimeout(sampleTimer.current)
      sampleTimer.current = window.setTimeout(
        () => players.pause(),
        Math.max(500, (end - start) * 1000),
      )
    },
    [players],
  )

  if (!jobId) {
    return (
      <div className="h-screen overflow-y-auto">
        <UploadPanel onCreated={setJobId} onOpen={setJobId} />
      </div>
    )
  }

  if (error && !job) {
    return (
      <Shell onReset={() => setJobId(null)}>
        <div className="rounded-lg border border-[var(--color-bad)]/30 bg-[var(--color-bad-soft)] px-4 py-3 text-sm text-[var(--color-bad)]">
          Could not load job {jobId}: {error}
        </div>
      </Shell>
    )
  }

  if (!job) {
    return (
      <Shell onReset={() => setJobId(null)}>
        <div className="text-[var(--color-muted)]">Loading…</div>
      </Shell>
    )
  }

  // The review screen needs one finished render; after that a re-dub keeps the
  // screen up and shows its progress over the dubbed player instead.
  const muxed = job.stages.find((s) => s.name === 'mux')
  const everRendered = muxed?.status === 'done'
  const running = job.stages.find((s) => s.status === 'running')
  // Include the count while rendering voices, so a re-dub shows movement
  // rather than an indefinite spinner.
  const stageLabel = running
    ? [STAGE_LABELS[running.name] ?? running.name, running.progress != null
        ? `${Math.round(running.progress * 100)}%`
        : null]
        .filter(Boolean)
        .join(' · ')
    : undefined

  // Stopped after profiling, waiting to be told who is who.
  if (job.status === 'awaiting_speakers') {
    return (
      <Shell onReset={() => setJobId(null)} title={job.filename}>
        <ConfirmSpeakers job={job} onConfirmed={setJob} />
      </Shell>
    )
  }

  if (!everRendered) {
    return (
      <Shell onReset={() => setJobId(null)} title={job.filename}>
        <div className="h-full overflow-y-auto">
          <ProcessingStepper job={job} />
        </div>
      </Shell>
    )
  }

  return (
    <Shell
      onReset={() => setJobId(null)}
      title={job.filename}
      status={job.status}
      footer={
        <HistoryBar variant="strip" currentJobId={job.id} onOpen={setJobId} />
      }
    >
      <div className="grid h-full min-h-0 gap-3 xl:grid-cols-[minmax(0,1fr)_24rem]">
        <div className="flex min-h-0 flex-col gap-3">
          <DualPlayer
            job={job}
            players={players}
            busy={busy}
            stageLabel={stageLabel}
            timeline={
              <SpeakerTimeline
                job={job}
                currentTime={players.currentTime}
                onSeek={players.seek}
              />
            }
          />
          <div className="card min-h-0 shrink-0 p-3">
            <SpeakerPanel
              job={job}
              busy={busy}
              onChanged={setJob}
              onPlaySample={playSample}
            />
          </div>
        </div>

        <aside className="flex min-h-0 flex-col gap-3">
          <TranscriptTable
            job={job}
            currentTime={players.currentTime}
            busy={busy}
            onSeek={players.seek}
            onChanged={setJob}
          />
          <MetricsPanel job={job} />
        </aside>
      </div>
    </Shell>
  )
}

/**
 * How much of the history strip shows without scrolling.
 *
 * Enough for its heading, so the strip is discoverable, but it stays out of the
 * way: the players and transcript get the whole viewport, which is what they
 * lost when the strip was inside it.
 */
const HISTORY_PEEK_PX = 46

function Shell({
  children,
  onReset,
  title,
  status,
  footer,
}: {
  children: React.ReactNode
  onReset: () => void
  title?: string
  status?: string
  footer?: React.ReactNode
}) {
  if (footer) {
    return (
      <div className="h-screen w-screen overflow-y-auto">
        <div
          className="flex flex-col"
          style={{ height: `calc(100vh - ${HISTORY_PEEK_PX}px)` }}
        >
          <ShellHeader onReset={onReset} title={title} status={status} />
          <main className="min-h-0 flex-1 overflow-hidden p-3">{children}</main>
        </div>
        <div className="px-3 pb-3">{footer}</div>
      </div>
    )
  }

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden">
      <ShellHeader onReset={onReset} title={title} status={status} />
      <main className="min-h-0 flex-1 overflow-hidden p-3">{children}</main>
    </div>
  )
}

function ShellHeader({
  onReset,
  title,
  status,
}: {
  onReset: () => void
  title?: string
  status?: string
}) {
  return (
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-[var(--color-line)] bg-[var(--color-surface)] px-4 py-2.5">
        <div className="min-w-0">
          <h1 className="text-base font-semibold tracking-tight">AI Video Dubbing</h1>
          {title && (
            <p className="truncate text-xs text-[var(--color-muted)]">{title}</p>
          )}
        </div>
        <div className="flex items-center gap-2">
          {status === 'running' && (
            <span className="flex items-center gap-1.5 rounded-full bg-[var(--color-accent-soft)] px-2.5 py-1 text-xs text-[var(--color-accent)]">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--color-accent)]" />
              Rendering
            </span>
          )}
          {status === 'error' && (
            <span className="rounded-full bg-[var(--color-bad-soft)] px-2.5 py-1 text-xs text-[var(--color-bad)]">
              Failed
            </span>
          )}
          <button
            onClick={onReset}
            className="focusable rounded-lg border border-[var(--color-line)] px-3 py-1.5 text-sm transition hover:border-[var(--color-accent)] hover:text-[var(--color-accent)]"
          >
            New video
          </button>
        </div>
      </header>
  )
}
