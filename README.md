# AI Video Dubbing

Upload a multi-speaker news video in any Indian language. Each speaker is detected
and diarized, their gender estimated from vocal pitch, the speech translated into
Hindi or English, and a gender-matched voiceover rendered back over the original
video — with the original audio muted.

The review screen puts the original and dubbed video side by side on one transport,
so you can A/B them frame-locked.

## Demo

[![Watch AI Video Dubbing Demo (Tamil to English)](docs/demo-preview.png)](docs/demo.mp4)

> **[Watch the 49s Demo Video (`docs/demo.mp4`)](docs/demo.mp4)** — Side-by-side A/B playback of a live Tamil legislative broadcast dubbed into English, featuring synchronized dual-column transcripts (click any line to re-dub), a `Who speaks when` speaker timeline, per-speaker voice/gender controls, and timing quality metrics (`Early parts: 0.01s`, `Speedup lines: 0`).

## What it costs

About **$0.54 per 5-minute video** (Scribe $0.02 + translation $0.07 + voiceover $0.45).
Voiceover is ~85% of that, so editing a line re-synthesizes only that line (~$0.005)
rather than the whole video.

## Stack

| Stage | Service |
|---|---|
| Transcribe + diarize + language ID | ElevenLabs Scribe v2 — $0.22/hr, diarization included |
| Speaker gender | Local pitch (F0) — no API, no GPU, 16/16 on real-speech fixtures |
| Translate | OpenAI, duration-budgeted and context-batched |
| Voiceover | ElevenLabs TTS — `eleven_multilingual_v2` |
| Audio/video | ffmpeg |

Tamil, Telugu, Hindi, Bengali, Malayalam and Gujarati are all in Scribe's top
accuracy tier (5–10% WER), which is what makes this viable for Indic news audio.

## Setup

Requires Python 3.12+, Node 20+, and ffmpeg on PATH.

```bash
# Backend
cd backend
python -m venv .venv
./.venv/Scripts/python.exe -m pip install -r requirements.txt   # Windows
# source .venv/bin/activate && pip install -r requirements.txt  # macOS/Linux

cp .env.example .env    # then add your two API keys
```

```bash
# Frontend
cd frontend
npm install
```

## Run

Two terminals:

```bash
cd backend && ./.venv/Scripts/python.exe -m uvicorn app.main:app --reload --port 8000
```

```bash
cd frontend && npm run dev
```

Open http://localhost:5173. Check http://localhost:8000/api/health to confirm both
keys are loaded.

## Run the pipeline without the UI

Useful for iterating on one stage without re-uploading:

```bash
cd backend
./.venv/Scripts/python.exe -m app.pipeline.runner --file clip.mp4 --lang hi --speakers 3
./.venv/Scripts/python.exe -m app.pipeline.runner --job <job_id> --only synthesize,assemble,mux
```

Everything lands in `data/jobs/<job_id>/` as plain files — `segments.json` inside
`job.json`, `audio.wav`, `tts/seg_*.wav`, `dub.wav`, `dubbed.mp4` — so you can
inspect any stage by hand.

## Tests

```bash
cd backend && ./.venv/Scripts/python.exe -m pytest
```

67 tests covering the parts that decide whether the dub lands in the right place:
segmentation from Scribe's word stream, gender classification against real speech,
sample-exact slot boundaries and interruption cuts, timeline assembly, voice
assignment, and SRT export. The cloud stages are exercised by a real run.

## How the pipeline works

Ten stages, each writing its output to the job directory so any stage can re-run
without redoing the ones before it:

`ingest → extract → separate → transcribe → profile →` **[confirm speakers]** `→ translate → assign → synthesize → assemble → mux`

Editing a translation or swapping a voice re-runs only the last three.

### Timing — the part that decides whether it looks right

The original audio is **always** dropped; the output carries only the dub. Each
line is then fitted to the window its speaker actually occupied:

1. A **character budget** during translation, derived from the time slot.
2. **Leading/trailing silence trimmed** off the TTS render, so speech begins on the
   segment's first sample rather than wherever the model chose to start.
3. **Voice speed** at synthesis (capped 1.15×) — asking the voice to speak faster
   sounds better than stretching finished audio.
4. **ffmpeg atempo** in *both* directions — up to 1.6× for a line that runs long,
   down to 0.78× for one that would otherwise finish early.
5. **Pause widening** for whatever slowing alone cannot close. Translating a
   verbose language into a terser one leaves the dub short, and padding the end
   makes it stop dead while the original speaker is still talking. Instead the
   leftover time is spread across the line's *own* pauses, weighted by their
   length so the rhythm survives, capped at 900 ms each so no gap reads as a
   dropout. A 6 s turn whose dub renders in 2.5 s used to stop at 3.0 s; it now
   runs the full 6.0 s. The clip is then forced to an exact sample count so error
   cannot accumulate.
6. A **hard boundary** at the next speaker's first sample. Nothing may cross it.

A line that comes back under 70% of its character budget is sent back to the
translator once for a fuller rendering, because no amount of stretching can
honestly fill a slot the translation has too few words for.

**Interruptions.** A segment's boundary is the start of the next segment *whoever
is speaking*. If a woman cuts a man off four seconds into his sentence, his dub is
cut at that sample and hers begins on it — no overlap, no bleed. Speech that could
not be fitted is reported as `trimmed` in the UI rather than silently spilling over.

See `tests/test_timing.py` — these guarantees are asserted at sample level.

### Speakers

Speakers are numbered **in the order they first speak** — whoever opens the clip is
Speaker 1. Ordering by talk time instead meant labels moved around between runs,
which made them useless for following a panel.

Changing a speaker's voice or gender asks for confirmation, then re-records **only
that speaker's lines**; everyone else's audio is reused from cache. Same for editing
a single translated line. `tests/test_timing.py` asserts both.

Renders run `TTS_CONCURRENCY` at a time (default 4) over one connection pool —
roughly 3.5x faster than the one-at-a-time loop that made a re-dub look hung. Each
call has a 90 s timeout and two retries on rate limits and 5xx, so one stalled
request no longer freezes the job. Progress is written to the job as it goes, so the
percentage keeps moving whether the UI is on the event stream or polling.

### Gender detection, and why you confirm it

Pitch (median of per-chunk medians, threshold 160 Hz) scores **16/16** on recorded
speech fixtures — male voices land at 87–140 Hz, female at 173–247 Hz. Run
`python -m tests.eval_gender` to see it.

**It does not generalise to synthetic voices.** On an AI-generated test clip with
three speakers, pitch measured 185 / 220 / 256 Hz and called all three female; two
were male. Five methods were tried against that clip and none separated them:

| Method | Result |
|---|---|
| Praat autocorrelation | 185 / 220 / 256 Hz — all "female" |
| Praat with octave-jump penalty | 184 / 222 / 255 — unchanged |
| Harmonic product spectrum | 184 / 162 / 248 — no better |
| Cepstrum (survives a missing fundamental) | 186 / 226 / 201 — confirms the harmonics really are that high |
| Formant dispersion (vocal tract length) | 1013 / 1093 / 1058 Hz — male and female overlap |

The audio was not sped up (2.68 words/sec) and isolating the vocals changed nothing,
so the pitches are real. These voices simply do not carry the usual acoustic cues.

Hence the default: **the pipeline stops after speaker detection and asks.** You hear a
sample of each speaker and set their gender before any voiceover exists. Correcting
a speaker there is free; correcting it after the render means paying for TTS twice.
Turn the gate off with the checkbox on the upload screen if detection is reliable for
your material.

### Background music and effects (optional, off by default)

`SEPARATION_BACKEND` controls whether the original music and atmosphere are kept
under the dub:

| Value | Behaviour |
|---|---|
| `none` *(default)* | Original audio dropped entirely. Fast. |
| `elevenlabs` | Voice isolation, background recovered by per-block least-squares subtraction. ~$0.10/min. |
| `demucs` | Best quality separation. **Needs a GPU** — on CPU it runs ~14× realtime, so over an hour for a five-minute clip. |
| `auto` | demucs if CUDA is present, else elevenlabs, else none. |

To use demucs on an NVIDIA GPU, replace the CPU torch build:

```bash
pip install --force-reinstall torch torchaudio --index-url https://download.pytorch.org/whl/cu124
```

## Deploying to Render

One Docker service serves both the API and the built frontend, so there is a single
origin and no CORS to configure.

1. Push this repo to GitHub.
2. In Render: **New → Blueprint**, point it at the repo. `render.yaml` is picked up
   automatically.
3. Set `ELEVENLABS_API_KEY` and `OPENAI_API_KEY` in the dashboard (they are marked
   `sync: false`, so they are never committed).
4. Deploy. Health check is `/api/health`, which also reports whether both keys loaded.

Build it locally first if you want to check it:

```bash
docker build -t asr-dubbing .
docker run --rm -p 8000:8000 --env-file backend/.env -v "$PWD/data:/data" asr-dubbing
```

### Four things that will bite you on Render

**The free tier will not work.** It has no persistent disk, and the service sleeps
after inactivity — which kills any job mid-render, because jobs run in a background
thread rather than a queue. `render.yaml` therefore asks for `starter`.

**Keep it at one instance.** A job's state lives in its directory on disk and its
progress in that process's memory. Scale to two instances and a job started on one
is invisible to the other, so polling returns 404 half the time. Horizontal scaling
needs a real queue (Redis + a worker), which this POC does not have.

**The disk is not optional.** Everything a job produces — source video, transcript,
TTS clips, rendered output, and your voice favourites — lives under `DATA_DIR`.
Without the mounted disk in `render.yaml`, all of it is wiped on every deploy.

**Large uploads can time out.** The video is posted in a single request. Render's
proxy will cut off very long uploads, so a 500 MB file over a slow connection may
fail. For a demo, clips of a few minutes are fine.

### What is deliberately not in the image

`torch`, `demucs` and `transformers` are excluded — they add several GB and neither
default path uses them. They live in `backend/requirements-ml.txt` and are only
needed for `SEPARATION_BACKEND=demucs` or `GENDER_MODEL_ENABLED=true`.

## Known limits

- Gender detection is a pitch threshold. It is accurate on the voices measured so
  far, but the UI still lets you correct a speaker in one click.
- Overlapping speech is diarized as best Scribe can manage; heavy crosstalk degrades.
- No lip sync — this is voiceover, not visual retiming.
- Single-user, no auth, jobs run in-process. It is a POC.
