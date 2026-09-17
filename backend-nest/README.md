# Backend (NestJS)

A port of the Python/FastAPI backend. Same pipeline, same job format on disk,
same HTTP surface — see [API.md](./API.md), or `GET /api/docs` for the
interactive reference.

## Run it

Requires Node 20+ and **ffmpeg on PATH**.

```bash
npm install
cp .env.example .env     # then add your two API keys
npm run start:dev        # http://localhost:8000
```

```bash
npm run build && npm run start:prod
npm test                 # 28 tests, no API keys needed
```

Check `GET /api/health` to confirm both keys loaded.

## Layout

```
src/
  main.ts                 bootstrap, Swagger, static frontend, CORS
  app.module.ts           wiring
  config/configuration.ts every tunable + pricing constants
  common/
    models.ts             Job, Segment, Speaker, Stage, Usage, Metrics
    store.service.ts      job directories, atomic writes, progress bus
    preferences.service.ts voice favourites and usage history
  media/
    wav.ts                WAV read/write and DSP helpers (replaces numpy + soundfile)
    media.service.ts      ffmpeg and ffprobe
  pipeline/
    timeline.ts           slot boundaries and fit planning (pure, heavily tested)
    asr.service.ts        ElevenLabs Scribe: transcribe + diarize
    gender.service.ts     pitch measurement per speaker
    translate.service.ts  OpenAI, duration-budgeted, context-batched
    voices.service.ts     catalog and gender-matched assignment
    tts.service.ts        ElevenLabs TTS, concurrent, cached, retried
    assemble.service.ts   time-fitting, pause widening, mixing, SRT
    separation.service.ts optional music/voice split
    runner.service.ts     the ten-stage orchestrator
  jobs/ voices/           controllers and DTOs
```

## What changed in the port, and why

**Pitch detection is less robust.** The Python version used Praat (via
`parselmouth`) with autocorrelation as a fallback. Praat has no Node equivalent,
so this uses the autocorrelation path only. On clean speech the two agree
closely; on noisy or compressed audio Praat's voicing decision is better.

Measured side by side on the same clip:

| Speaker | Python (Praat) | Node (autocorrelation) |
|---|---|---|
| 1 | 185.1 Hz | 186.0 Hz |
| 2 | 228.2 Hz | 246.2 Hz |
| 3 | 256.1 Hz | 255.5 Hz |

Same gender verdict for all three. This matters less than it looks, because
nothing depends on the verdict — a human confirms the speakers before any
voiceover is generated. It produces the starting suggestion, not the answer.

**The local demucs separation backend is gone.** It needs a GPU to be usable at
all; on CPU it ran roughly 14× realtime, over an hour for a five-minute clip.
`SEPARATION_BACKEND` is now `none` (default) or `elevenlabs`.

**numpy and soundfile are hand-rolled.** `media/wav.ts` reads and writes 16-bit
PCM WAV and provides the few array operations the pipeline needs. It handles the
one format ffmpeg produces and throws on anything else, rather than guessing.

Everything else is a direct translation: the same slot boundaries, the same fit
planning, the same pause-widening, the same caching and concurrency.

## Verified

Run end to end against a real 30-second clip with three speakers:

```
transcribe  8 segments, 3 speakers, language hin
profile     3 speaker(s): Speaker 1, Speaker 2, Speaker 3
            → status awaiting_speakers   (gate fires)
confirm     male, male, female
assign      Roger / Charlie / Sarah      (gender-matched)
done        worstTrim 0.428s, 2 sped up, wall 19.9s, cost $0.0459
```

Output: original audio gone, dub present, video stream copied untouched at
1724×970. Range requests return `206`, so both players seek.

Per-line fitting used both directions — `tempo=0.78` on lines that would have
finished early, `tempo=1.6` on lines that ran long.

## Tests

```bash
npm test
```

28 tests across two suites:

- **`test/timeline.spec.ts`** — the timing guarantees, ported from the Python
  suite with the same numbers: interruption cuts at the interrupter's first
  sample, slots follow playback order, short lines report leftover fill, long
  lines borrow following silence before speeding past the cap.
- **`test/audio.spec.ts`** — WAV round-trip and clamping, silence trimming,
  pause detection, pause widening, pitch measurement across 110–240 Hz, and
  overlap headroom.

No API keys required; nothing here calls out to a network.
