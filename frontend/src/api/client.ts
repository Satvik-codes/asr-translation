import type { Job, Voice } from './types'

const BASE = '/api'

async function json<T>(resp: Response): Promise<T> {
  if (!resp.ok) {
    const body = await resp.text()
    throw new Error(body || `${resp.status} ${resp.statusText}`)
  }
  return resp.json() as Promise<T>
}

export async function createJob(form: FormData): Promise<{ id: string }> {
  return json(await fetch(`${BASE}/jobs`, { method: 'POST', body: form }))
}

export interface JobSummary {
  id: string
  filename: string
  status: Job['status']
  created_at: string
  target_language: 'hi' | 'en'
}

/** Used to reconcile browser history against the jobs the backend still holds. */
export async function getJobs(): Promise<JobSummary[]> {
  return json(await fetch(`${BASE}/jobs`))
}

export async function getJob(id: string): Promise<Job> {
  return json(await fetch(`${BASE}/jobs/${id}`))
}

export async function getVoices(): Promise<Voice[]> {
  return json(await fetch(`${BASE}/voices`))
}

export async function patchSegment(id: string, segmentId: number, translated: string): Promise<Job> {
  return json(
    await fetch(`${BASE}/jobs/${id}/segments/${segmentId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ translated }),
    }),
  )
}

export async function patchSpeaker(
  id: string,
  speakerId: string,
  patch: { gender?: string; voice_id?: string },
): Promise<Job> {
  return json(
    await fetch(`${BASE}/jobs/${id}/speakers/${encodeURIComponent(speakerId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    }),
  )
}

export async function setVoiceFavorite(voiceId: string, favorite: boolean): Promise<Voice[]> {
  return json(
    await fetch(`${BASE}/voices/${voiceId}/favorite`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ favorite }),
    }),
  )
}

export async function confirmSpeakers(
  id: string,
  speakers: { id: string; gender: string; voice_id?: string }[],
): Promise<Job> {
  return json(
    await fetch(`${BASE}/jobs/${id}/speakers/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ speakers }),
    }),
  )
}

export const speakerSampleUrl = (id: string, speakerId: string) =>
  `${BASE}/jobs/${id}/speakers/${encodeURIComponent(speakerId)}/sample`

export const mediaUrl = (id: string, kind: 'original' | 'dubbed') =>
  `${BASE}/jobs/${id}/media/${kind}`

export const exportUrl = (id: string, kind: 'json' | 'srt' | 'srt-translated') =>
  `${BASE}/jobs/${id}/export/${kind}`

export const eventsUrl = (id: string) => `${BASE}/jobs/${id}/events`
