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
  const { metrics, usage } = job
  const totalCost = usage.stt_cost + usage.tts_cost + usage.translate_cost
  const worst = metrics.max_drift ?? 0

  return (
    <section className="card shrink-0 p-3">
      <h3 className="text-sm font-semibold">Quality &amp; cost</h3>
      <p className="mb-3 mt-1 text-xs text-[var(--color-muted)]">
        Every line is cut to fit its speaker&rsquo;s turn. &ldquo;Trimmed&rdquo; is
        speech that could not be fitted even at the fastest allowed rate.
      </p>

      <div className="grid grid-cols-3 gap-2">
        <Stat
          label="Worst trim"
          value={`${worst.toFixed(2)}s`}
          tone={worst <= 0.2 ? 'good' : 'warn'}
          hint={`median ${(metrics.median_drift ?? 0).toFixed(2)}s`}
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
        <Stat label="Total cost" value={`$${totalCost.toFixed(3)}`} />
        <Stat
          label="Voiceover"
          value={`$${usage.tts_cost.toFixed(3)}`}
          hint={`${usage.tts_characters.toLocaleString()} chars`}
        />
        <Stat
          label="Transcribe + translate"
          value={`$${(usage.stt_cost + usage.translate_cost).toFixed(3)}`}
          hint={`${(
            usage.translate_input_tokens + usage.translate_output_tokens
          ).toLocaleString()} tokens`}
        />
      </div>

      {job.separation_degraded && (
        <p className="mt-3 rounded-lg border border-[var(--color-warn)]/30 bg-[var(--color-warn-soft)] px-3 py-2 text-xs text-[var(--color-warn)]">
          No voice separator was available, so the background is silent. The dub is
          correct but the original music and atmosphere are missing.
        </p>
      )}

      <div className="mt-4 flex flex-wrap gap-2">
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
