import { useCallback, useEffect, useRef, useState } from 'react'

export type Track = 'original' | 'dubbed'

const DRIFT_TOLERANCE = 0.25 // seconds before we forcibly re-align the two players

/**
 * Drives two <video> elements as one transport.
 *
 * The comparison only means anything if both sides show the same frame, so the
 * dubbed player is treated as the clock and the original is nudged back whenever
 * it drifts. Only one track is audible at a time — that A/B swap is the whole
 * point of the screen.
 */
export function useSyncedPlayers() {
  const originalRef = useRef<HTMLVideoElement | null>(null)
  const dubbedRef = useRef<HTMLVideoElement | null>(null)

  const [playing, setPlaying] = useState(false)
  const [currentTime, setCurrentTime] = useState(0)
  const [duration, setDuration] = useState(0)
  const [activeTrack, setActiveTrack] = useState<Track>('dubbed')

  const both = useCallback(
    (fn: (el: HTMLVideoElement) => void) => {
      for (const ref of [originalRef, dubbedRef]) {
        if (ref.current) fn(ref.current)
      }
    },
    [],
  )

  const seek = useCallback(
    (time: number) => {
      both((el) => {
        el.currentTime = time
      })
      setCurrentTime(time)
    },
    [both],
  )

  const play = useCallback(() => {
    both((el) => void el.play().catch(() => undefined))
    setPlaying(true)
  }, [both])

  const pause = useCallback(() => {
    both((el) => el.pause())
    setPlaying(false)
  }, [both])

  const toggle = useCallback(() => (playing ? pause() : play()), [playing, pause, play])

  // Mute whichever track isn't selected. Both keep playing so the video stays
  // in step; only the audio switches.
  useEffect(() => {
    if (originalRef.current) originalRef.current.muted = activeTrack !== 'original'
    if (dubbedRef.current) dubbedRef.current.muted = activeTrack !== 'dubbed'
  }, [activeTrack])

  // The dubbed player is the clock; correct the original only when it has
  // drifted far enough to be visible, so we aren't fighting it every frame.
  const onTimeUpdate = useCallback(() => {
    const leader = dubbedRef.current
    const follower = originalRef.current
    if (!leader) return

    setCurrentTime(leader.currentTime)
    if (follower && Math.abs(follower.currentTime - leader.currentTime) > DRIFT_TOLERANCE) {
      follower.currentTime = leader.currentTime
    }
  }, [])

  const onLoadedMetadata = useCallback(() => {
    const leader = dubbedRef.current
    if (leader && Number.isFinite(leader.duration)) setDuration(leader.duration)
  }, [])

  return {
    originalRef,
    dubbedRef,
    playing,
    currentTime,
    duration,
    activeTrack,
    setActiveTrack,
    seek,
    play,
    pause,
    toggle,
    onTimeUpdate,
    onLoadedMetadata,
    setPlaying,
  }
}
