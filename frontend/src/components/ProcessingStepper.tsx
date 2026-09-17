import { STAGE_LABELS } from '../api/types'
import type { Job } from '../api/types'

interface Props {
  job: Job
  compact?: boolean
}

const DOT: Record<string, string> = {
  done: 'bg-[var(--color-good)]',
  running: 'bg-[var(--color-accent)] animate-pulse',
  error: 'bg-[var(--color-bad)]',
  pending: 'bg-[var(--color-line-strong)]',
  skipped: 'bg-[var(--color-line)]',
}

export default function ProcessingStepper({ job, compact = false }: Props) {
  const done = job.stages.filter((s) => s.status === 'done').length
  const running = job.stages.find((s) => s.status === 'running')

  return (
    <div className={compact ? '' : 'mx-auto w-full max-w-2xl px-4 py-12'}>
      {!compact && (
        <>
          <h2 className="text-2xl font-semibold tracking-tight">{job.filename}</h2>
          <p className="mt-1 text-[var(--color-muted)]">
            {running ? STAGE_LABELS[running.name] ?? running.name : 'Finishing up'} —
            step {Math.min(done + 1, job.stages.length)} of {job.stages.length}
          </p>

          <div className="mt-4 h-1.5 w-full overflow-hidden rounded-full bg-[var(--color-line)]">
            <div
              className="h-full rounded-full bg-[var(--color-accent)] transition-all duration-500"
              style={{ width: `${(done / job.stages.length) * 100}%` }}
            />
          </div>

          {(job.source_language || job.speakers.length > 0) && (
            <p className="mt-3 text-sm text-[var(--color-muted)]">
              {job.source_language && <>Detected source: <strong>{job.source_language}</strong></>}
              {job.speakers.length > 0 && <> · {job.speakers.length} speakers found</>}
            </p>
          )}
        </>
      )}

      <ol className={compact ? 'space-y-0.5' : 'mt-6 space-y-0.5'}>
        {job.stages.map((stage) => (
          <li
            key={stage.name}
            className={`flex items-start gap-3 rounded-lg px-3 py-2 ${
              stage.status === 'running' ? 'bg-[var(--color-accent-soft)]' : ''
            }`}
          >
            <span className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${DOT[stage.status]}`} />
            <div className="min-w-0 flex-1">
              <div className="flex items-baseline justify-between gap-3">
                <span
                  className={`text-sm ${
                    stage.status === 'pending' ? 'text-[var(--color-faint)]' : ''
                  }`}
                >
                  {STAGE_LABELS[stage.name] ?? stage.name}
                </span>
                {stage.status === 'running' && stage.progress != null ? (
                  <span className="shrink-0 text-xs tabular-nums text-[var(--color-accent)]">
                    {Math.round(stage.progress * 100)}%
                  </span>
                ) : stage.duration != null ? (
                  <span className="shrink-0 text-xs tabular-nums text-[var(--color-faint)]">
                    {stage.duration.toFixed(1)}s
                  </span>
                ) : null}
              </div>
              {stage.message && (
                <div className="truncate text-xs text-[var(--color-muted)]">{stage.message}</div>
              )}
              {stage.error && (
                <div className="text-xs text-[var(--color-bad)]">{stage.error}</div>
              )}
            </div>
          </li>
        ))}
      </ol>

      {job.error && (
        <div className="mt-4 rounded-lg border border-[var(--color-bad)]/30 bg-[var(--color-bad-soft)] px-4 py-3 text-sm text-[var(--color-bad)]">
          {job.error}
        </div>
      )}
    </div>
  )
}
