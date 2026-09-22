import { useRef, useState } from 'react'
import { createJob } from '../api/client'
import HistoryBar from './HistoryBar'
import VoiceBrowser from './VoiceBrowser'

interface Props {
  onCreated: (jobId: string) => void
  onOpen: (jobId: string) => void
}

export default function UploadPanel({ onCreated, onOpen }: Props) {
  const [file, setFile] = useState<File | null>(null)
  const [language, setLanguage] = useState<'hi' | 'en'>('hi')
  const [speakers, setSpeakers] = useState('')
  const [voiceIds, setVoiceIds] = useState<string[]>([])
  const [confirmSpeakers, setConfirmSpeakers] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [dragging, setDragging] = useState(false)
  const inputRef = useRef<HTMLInputElement | null>(null)

  async function submit() {
    if (!file) return
    setBusy(true)
    setError(null)
    try {
      const form = new FormData()
      form.append('file', file)
      form.append('target_language', language)
      if (speakers) form.append('speakers', speakers)
      form.append('confirm_speakers', String(confirmSpeakers))
      if (voiceIds.length) form.append('preferred_voices', voiceIds.join(','))
      const { id } = await createJob(form)
      onCreated(id)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setBusy(false)
    }
  }

  return (
    <div className="mx-auto w-full max-w-3xl px-4 py-12">
      <h1 className="text-3xl font-semibold tracking-tight">AI Video Dubbing</h1>
      <p className="mt-2 text-[var(--color-muted)]">
        Upload a multi-speaker news clip. Every speaker is detected and re-voiced in
        your target language, over the original music and atmosphere.
      </p>

      <div
        onDragOver={(e) => {
          e.preventDefault()
          setDragging(true)
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault()
          setDragging(false)
          const dropped = e.dataTransfer.files?.[0]
          if (dropped) setFile(dropped)
        }}
        onClick={() => inputRef.current?.click()}
        className={`mt-8 cursor-pointer rounded-xl border-2 border-dashed bg-white p-10 text-center transition ${
          dragging
            ? 'border-[var(--color-accent)] bg-[var(--color-accent-soft)]'
            : 'border-[var(--color-line-strong)] hover:border-[var(--color-accent)]'
        }`}
      >
        <input
          ref={inputRef}
          type="file"
          accept="video/*"
          hidden
          onChange={(e) => setFile(e.target.files?.[0] ?? null)}
        />
        {file ? (
          <>
            <div className="font-medium">{file.name}</div>
            <div className="mt-1 text-sm text-[var(--color-muted)]">
              {(file.size / 1024 / 1024).toFixed(1)} MB — click to choose another
            </div>
          </>
        ) : (
          <>
            <div className="text-lg">Drop a video here</div>
            <div className="mt-1 text-sm text-[var(--color-muted)]">
              or click to browse — MP4, MOV, MKV
            </div>
          </>
        )}
      </div>

      <div className="mt-6 grid gap-4 sm:grid-cols-2">
        <label className="block">
          <span className="text-sm font-medium">Dub into</span>
          <select
            value={language}
            onChange={(e) => setLanguage(e.target.value as 'hi' | 'en')}
            className="focusable mt-1.5 w-full rounded-lg border border-[var(--color-line)] bg-white px-3 py-2"
          >
            <option value="hi">Hindi</option>
            <option value="en">English</option>
          </select>
          <span className="mt-1 block text-xs text-[var(--color-muted)]">
            Source language is detected automatically.
          </span>
        </label>

        <label className="block">
          <span className="text-sm font-medium">Number of speakers</span>
          <input
            type="number"
            min={1}
            max={32}
            placeholder="Auto"
            value={speakers}
            onChange={(e) => setSpeakers(e.target.value)}
            className="focusable mt-1.5 w-full rounded-lg border border-[var(--color-line)] bg-white px-3 py-2"
          />
          <span className="mt-1 block text-xs text-[var(--color-muted)]">
            Optional. A hint improves speaker separation.
          </span>
        </label>
      </div>

      <div className="mt-4">
        <VoiceBrowser selected={voiceIds} onChange={setVoiceIds} />
      </div>

      <label className="mt-4 flex cursor-pointer items-start gap-3 rounded-lg border border-[var(--color-line)] bg-white px-4 py-3">
        <input
          type="checkbox"
          checked={confirmSpeakers}
          onChange={(e) => setConfirmSpeakers(e.target.checked)}
          className="mt-0.5 accent-[var(--color-accent)]"
        />
        <span className="text-sm">
          Let me confirm each speaker before dubbing
          <span className="mt-0.5 block text-xs text-[var(--color-muted)]">
            Pauses after speaker detection so you can hear each voice and set its
            gender. Recommended — fixing it afterwards means paying for the
            voiceover twice.
          </span>
        </span>
      </label>

      <p className="mt-3 text-xs text-[var(--color-muted)]">
        The original speech is always removed from the output video.
      </p>

      {error && (
        <div className="mt-4 rounded-lg border border-[var(--color-bad)]/30 bg-[var(--color-bad-soft)] px-4 py-3 text-sm text-[var(--color-bad)]">
          {error}
        </div>
      )}

      <button
        onClick={submit}
        disabled={!file || busy}
        className="focusable mt-6 w-full rounded-lg bg-[var(--color-accent)] px-4 py-3 font-medium text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:bg-[var(--color-line-strong)]"
      >
        {busy ? 'Uploading…' : 'Start dubbing'}
      </button>

      <div className="mt-10">
        <HistoryBar variant="grid" onOpen={onOpen} />
      </div>
    </div>
  )
}
