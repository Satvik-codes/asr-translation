import { exportUrl, mediaUrl } from '../api/client'
import type { Job } from '../api/types'

interface Props {
  job: Job
}

function Stat({
  label,
  value,
  hint,
  tone,
}: {
  label: string
  value: string
  hint?: string
  tone?: 'good' | 'warn'
}) {
  const color =
    tone === 'warn'
      ? 'text-[var(--color-warn)]'
      : tone === 'good'
        ? 'text-[var(--color-good)]'
        : ''
  return (
    <div className="rounded-lg border border-[var(--color-line)] bg-[var(--color-subtle)] px-3 py-2">
      <div className="text-xs text-[var(--color-muted)]">{label}</div>
      <div className={`mt-0.5 text-lg font-semibold tabular-nums ${color}`}>{value}</div>
      {hint && <div className="text-[11px] text-[var(--color-faint)]">{hint}</div>}
    </div>
  )
}

export default function MetricsPanel({ job }: Props) {
  const { metrics } = job
  const worst = metrics.max_drift ?? 0

  return (
    <section className="card shrink-0 p-3">
      <h3 className="text-sm font-semibold">Quality</h3>
      <p className="mb-3 mt-1 text-xs text-[var(--color-muted)]">
        Every line is fitted to its speaker&rsquo;s turn. &ldquo;Ends early&rdquo;
        counts lines that stop while the speaker is still talking &mdash; the goal
        is zero. &ldquo;Trimmed&rdquo; is speech that would not fit even at the
        fastest allowed rate.
      </p>

      <div className="grid grid-cols-3 gap-2">
        <Stat
          label="Worst trim"
          value={`${worst.toFixed(2)}s`}
          tone={worst <= 0.2 ? 'good' : 'warn'}
          hint={`median ${(metrics.median_drift ?? 0).toFixed(2)}s`}
        />
        <Stat
          label="Ends early"
          value={`${metrics.segments_ending_early ?? 0}`}
          tone={(metrics.segments_ending_early ?? 0) === 0 ? 'good' : 'warn'}
          hint={
            (metrics.segments_ending_early ?? 0) === 0
              ? 'none stop before the speaker'
              : `worst ${(metrics.max_ends_early ?? 0).toFixed(2)}s`
          }
        />
        <Stat
          label="Sped-up lines"
          value={`${metrics.segments_over_speed}`}
          tone={
            metrics.segments_over_speed > metrics.segments_total * 0.2 ? 'warn' : 'good'
          }
          hint={`of ${metrics.segments_total} lines`}
        />
        <Stat
          label="Processing"
          value={`${(metrics.wall_time ?? 0).toFixed(0)}s`}
          hint={job.duration ? `for ${job.duration.toFixed(0)}s of video` : undefined}
        />
      </div>

      {job.separation_degraded && (
        <p className="mt-3 rounded-lg border border-[var(--color-warn)]/30 bg-[var(--color-warn-soft)] px-3 py-2 text-xs text-[var(--color-warn)]">
          No voice separator was available, so the background is silent. The dub is
          correct but the original music and atmosphere are missing.
        </p>
      )}

      <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
        <a
          href={mediaUrl(job.id, 'dubbed')}
          download={`dubbed-${job.filename}`}
          className="focusable rounded-lg bg-[var(--color-accent)] px-3 py-2 text-sm font-medium text-white transition hover:opacity-90"
        >
          Download video
        </a>
        {(
          [
            ['srt-translated', 'Translated SRT'],
            ['srt', 'Original SRT'],
            ['json', 'Full JSON'],
          ] as const
        ).map(([kind, label]) => (
          <a
            key={kind}
            href={exportUrl(job.id, kind)}
            download={`${job.id}-${kind}`}
            className="focusable rounded-lg border border-[var(--color-line)] px-3 py-2 text-sm transition hover:border-[var(--color-accent)] hover:text-[var(--color-accent)]"
          >
            {label}
          </a>
        ))}
      </div>
    </section>
  )
}
