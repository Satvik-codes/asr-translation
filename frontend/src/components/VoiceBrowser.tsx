import { useEffect, useMemo, useRef, useState } from 'react'
import { getVoices, setVoiceFavorite } from '../api/client'
import { VOICE_SORTS, type Voice, type VoiceSort } from '../api/types'

interface Props {
  /** Voice ids pinned to Speaker 1, 2, 3… in order. */
  selected: string[]
  onChange: (voiceIds: string[]) => void
  maxSelected?: number
}

const ANY = 'any'

function timeAgo(iso: string | null): string | null {
  if (!iso) return null
  const seconds = (Date.now() - new Date(iso).getTime()) / 1000
  if (seconds < 90) return 'just now'
  if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`
  if (seconds < 86400) return `${Math.round(seconds / 3600)}h ago`
  return `${Math.round(seconds / 86400)}d ago`
}

function sortVoices(voices: Voice[], sort: VoiceSort): Voice[] {
  const list = [...voices]
  switch (sort) {
    case 'recent':
      return list.sort((a, b) => (b.last_used ?? '').localeCompare(a.last_used ?? ''))
    case 'name':
      return list.sort((a, b) => a.name.localeCompare(b.name))
    case 'gender':
      return list.sort(
        (a, b) => a.gender.localeCompare(b.gender) || a.name.localeCompare(b.name),
      )
    default:
      // Favourites first, then whatever you reached for most recently.
      return list.sort(
        (a, b) =>
          Number(b.favorite) - Number(a.favorite) ||
          (b.last_used ?? '').localeCompare(a.last_used ?? '') ||
          a.name.localeCompare(b.name),
      )
  }
}

export default function VoiceBrowser({ selected, onChange, maxSelected = 6 }: Props) {
  const [voices, setVoices] = useState<Voice[]>([])
  const [sort, setSort] = useState<VoiceSort>('recommended')
  const [gender, setGender] = useState<string>(ANY)
  const [category, setCategory] = useState<string>(ANY)
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState(false)
  const audioRef = useRef<HTMLAudioElement | null>(null)

  useEffect(() => {
    getVoices()
      .then(setVoices)
      .catch(() => setVoices([]))
  }, [])

  const categories = useMemo(() => {
    const found = new Set<string>()
    for (const v of voices) {
      if (v.use_case) found.add(v.use_case)
      else if (v.category) found.add(v.category)
    }
    return [...found].sort()
  }, [voices])

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase()
    const filtered = voices.filter((v) => {
      if (gender !== ANY && v.gender !== gender) return false
      if (category !== ANY && v.use_case !== category && v.category !== category) return false
      if (!needle) return true
      return [v.name, v.accent, v.description, v.use_case].some((field) =>
        (field ?? '').toLowerCase().includes(needle),
      )
    })
    return sortVoices(filtered, sort)
  }, [voices, gender, category, query, sort])

  async function toggleFavorite(voice: Voice) {
    setVoices((prev) =>
      prev.map((v) => (v.voice_id === voice.voice_id ? { ...v, favorite: !v.favorite } : v)),
    )
    try {
      setVoices(await setVoiceFavorite(voice.voice_id, !voice.favorite))
    } catch {
      // Keep the optimistic flip; the next load will reconcile it.
    }
  }

  function toggleSelected(voice: Voice) {
    if (selected.includes(voice.voice_id)) {
      onChange(selected.filter((id) => id !== voice.voice_id))
    } else if (selected.length < maxSelected) {
      onChange([...selected, voice.voice_id])
    }
  }

  function preview(voice: Voice) {
    if (!voice.preview_url) return
    audioRef.current?.pause()
    const audio = new Audio(voice.preview_url)
    audioRef.current = audio
    void audio.play().catch(() => undefined)
  }

  return (
    <div className="card overflow-hidden">
      <button
        onClick={() => setOpen(!open)}
        className="focusable flex w-full items-center justify-between px-4 py-3 text-left"
      >
        <span>
          <span className="text-sm font-medium text-[var(--color-ink)]">Choose voices</span>
          <span className="ml-2 text-sm text-[var(--color-muted)]">
            {selected.length > 0
              ? `${selected.length} pinned in order`
              : 'Optional — otherwise matched automatically by gender'}
          </span>
        </span>
        <span className="text-[var(--color-faint)]">{open ? '▴' : '▾'}</span>
      </button>

      {open && (
        <div className="border-t border-[var(--color-line)]">
          <div className="flex flex-wrap gap-2 border-b border-[var(--color-line)] bg-[var(--color-subtle)] px-4 py-3">
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search voices"
              className="focusable min-w-40 flex-1 rounded-lg border border-[var(--color-line)] bg-white px-3 py-1.5 text-sm"
            />
            <select
              value={sort}
              onChange={(e) => setSort(e.target.value as VoiceSort)}
              className="focusable rounded-lg border border-[var(--color-line)] bg-white px-2 py-1.5 text-sm"
            >
              {VOICE_SORTS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
            <select
              value={gender}
              onChange={(e) => setGender(e.target.value)}
              className="focusable rounded-lg border border-[var(--color-line)] bg-white px-2 py-1.5 text-sm"
            >
              <option value={ANY}>Any gender</option>
              <option value="male">Male</option>
              <option value="female">Female</option>
            </select>
            {categories.length > 0 && (
              <select
                value={category}
                onChange={(e) => setCategory(e.target.value)}
                className="focusable rounded-lg border border-[var(--color-line)] bg-white px-2 py-1.5 text-sm capitalize"
              >
                <option value={ANY}>All categories</option>
                {categories.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
            )}
          </div>

          <ul className="max-h-80 overflow-y-auto">
            {visible.map((voice) => {
              const position = selected.indexOf(voice.voice_id)
              const used = timeAgo(voice.last_used)

              return (
                <li
                  key={voice.voice_id}
                  className="flex items-center gap-3 border-b border-[var(--color-line)] px-4 py-2.5 last:border-0 hover:bg-[var(--color-subtle)]"
                >
                  <button
                    onClick={() => void toggleFavorite(voice)}
                    aria-label={voice.favorite ? 'Remove favourite' : 'Add favourite'}
                    className={`focusable text-lg leading-none ${
                      voice.favorite ? 'text-amber-500' : 'text-[var(--color-line-strong)] hover:text-amber-400'
                    }`}
                  >
                    {voice.favorite ? '★' : '☆'}
                  </button>

                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-sm font-medium">{voice.name}</span>
                      <span className="shrink-0 rounded-full bg-[var(--color-subtle)] px-2 py-0.5 text-xs capitalize text-[var(--color-muted)]">
                        {voice.gender}
                      </span>
                    </div>
                    <div className="truncate text-xs text-[var(--color-muted)]">
                      {[voice.accent, voice.use_case || voice.category, used && `used ${used}`]
                        .filter(Boolean)
                        .join(' · ')}
                    </div>
                  </div>

                  {voice.preview_url && (
                    <button
                      onClick={() => preview(voice)}
                      className="focusable shrink-0 rounded-md border border-[var(--color-line)] px-2 py-1 text-xs text-[var(--color-muted)] hover:border-[var(--color-accent)] hover:text-[var(--color-accent)]"
                    >
                      ▶ Preview
                    </button>
                  )}

                  <button
                    onClick={() => toggleSelected(voice)}
                    disabled={position < 0 && selected.length >= maxSelected}
                    className={`focusable shrink-0 rounded-md px-2.5 py-1 text-xs font-medium transition ${
                      position >= 0
                        ? 'bg-[var(--color-accent)] text-white'
                        : 'border border-[var(--color-line)] text-[var(--color-muted)] hover:border-[var(--color-accent)] hover:text-[var(--color-accent)] disabled:opacity-40'
                    }`}
                  >
                    {position >= 0 ? `Speaker ${position + 1}` : 'Pin'}
                  </button>
                </li>
              )
            })}
            {visible.length === 0 && (
              <li className="px-4 py-6 text-center text-sm text-[var(--color-muted)]">
                No voices match those filters.
              </li>
            )}
          </ul>

          <p className="border-t border-[var(--color-line)] px-4 py-2 text-xs text-[var(--color-muted)]">
            Pinned voices are assigned in order — Speaker 1 is whoever talks most.
            Anyone not pinned gets a distinct voice matching their detected gender.
          </p>
        </div>
      )}
    </div>
  )
}
