import { useCallback, useEffect, useRef, useState } from 'react'
import { eventsUrl, getJob } from '../api/client'
import type { Job } from '../api/types'

const POLL_MS = 1200

/**
 * Tracks one job.
 *
 * Progress arrives over SSE, but the stream is deliberately not the only source
 * of truth. The server closes it as soon as a job reaches `done`, so a later
 * re-dub - changing a voice, editing a line - would publish its events into a
 * closed connection and the screen would sit there looking like nothing had
 * happened. A short poll runs whenever the job is busy, which covers that gap
 * and any dropped event.
 */
export function useJob(jobId: string | null) {
  const [job, setJob] = useState<Job | null>(null)
  const [error, setError] = useState<string | null>(null)
  const inFlight = useRef(false)

  const refresh = useCallback(async () => {
    if (!jobId || inFlight.current) return
    inFlight.current = true
    try {
      setJob(await getJob(jobId))
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      inFlight.current = false
    }
  }, [jobId])

  useEffect(() => {
    if (!jobId) {
      setJob(null)
      return
    }
    void refresh()

    const source = new EventSource(eventsUrl(jobId))
    source.onmessage = () => void refresh()
    source.onerror = () => {
      source.close()
      void refresh()
    }
    return () => source.close()
  }, [jobId, refresh])

  // Keep reading while work is outstanding, whatever the stream is doing.
  const busy = job?.status === 'running' || job?.status === 'queued'
  useEffect(() => {
    if (!busy) return
    const timer = window.setInterval(() => void refresh(), POLL_MS)
    return () => window.clearInterval(timer)
  }, [busy, refresh])

  return { job, error, refresh, setJob, busy: Boolean(busy) }
}
