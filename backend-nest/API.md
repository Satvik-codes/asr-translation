# AI Video Dubbing API

Upload a multi-speaker video; get it back re-voiced in Hindi or English, with the
original speech removed and each speaker given a distinct voice.

Interactive reference (generated from the code): **`GET /api/docs`**
Machine-readable OpenAPI: **`GET /api/docs-json`**

Base URL in development: `http://localhost:8000`

---

## The shape of a job

A job moves through ten stages. Each writes its output into the job's own
directory, so any stage can be re-run without redoing the ones before it.

```
ingest → extract → separate → transcribe → profile
   → [confirm speakers] → translate → assign → synthesize → assemble → mux
```

`status` is one of:

| Status | Meaning |
|---|---|
| `queued` | Accepted, not started |
| `running` | A stage is executing |
| `awaiting_speakers` | **Paused, waiting on you.** Nothing has been billed for TTS yet |
| `done` | `dubbed.mp4` is ready |
| `error` | Halted; `error` says where and why |

**`awaiting_speakers` is the one that needs handling.** Automatic gender
detection is a suggestion, not an answer — on synthetic or heavily processed
voices it is frequently wrong. The pipeline stops before spending anything on
voiceover and waits for `POST /speakers/confirm`. Skip the gate by uploading
with `confirm_speakers=false`.

---

## Typical flow

```
POST   /api/jobs                              → { id }
GET    /api/jobs/{id}/events                  (stream progress)
        … status becomes awaiting_speakers
GET    /api/jobs/{id}/speakers/{sid}/sample   (listen to each speaker)
POST   /api/jobs/{id}/speakers/confirm        → resumes
        … status becomes done
GET    /api/jobs/{id}/media/dubbed            (the result)
```

---

## Jobs

### `POST /api/jobs`

Upload a video and start dubbing. `multipart/form-data`.

| Field | Type | Default | Notes |
|---|---|---|---|
| `file` | binary | — | **Required.** MP4, MOV, MKV |
| `target_language` | `hi` \| `en` | `hi` | Source language is auto-detected |
| `speakers` | int 1–32 | auto | A hint; improves diarization when known |
| `confirm_speakers` | bool | `true` | Pause for confirmation before any TTS spend |
| `preferred_voices` | string | — | Comma-separated voice IDs pinned to Speaker 1, 2, 3 in order |

```bash
curl -X POST http://localhost:8000/api/jobs \
  -F "file=@clip.mp4" \
  -F "target_language=en" \
  -F "confirm_speakers=true"
```

```json
{ "id": "51b549246687", "status": "queued" }
```

Returns `400` if `preferred_voices` names a voice the account does not have.

---

### `GET /api/jobs`

Every job, newest first — `id`, `filename`, `status`, `createdAt`, `targetLanguage`.

---

### `GET /api/jobs/{jobId}`

The full job. This is the source of truth; the event stream is only a nudge to
re-read it.

```jsonc
{
  "id": "51b549246687",
  "status": "done",
  "filename": "demo4.mp4",
  "targetLanguage": "en",
  "duration": 29.752,
  "sourceLanguage": "hin",
  "confirmSpeakers": true,
  "speakersConfirmed": true,

  "stages": [
    { "name": "transcribe", "status": "done", "duration": 4.1,
      "message": "8 segments, 3 speakers, language hin", "progress": null }
  ],

  "speakers": [
    { "id": "speaker_0", "label": "Speaker 1", "gender": "male",
      "genderConfidence": 1, "medianF0": 186, "talkTime": 7.86,
      "segmentCount": 4, "color": "#2563eb",
      "voiceId": "CwhRBWXz...", "voiceName": "Roger",
      "sampleStart": 15.0, "sampleEnd": 18.4, "overridden": true }
  ],

  "segments": [
    { "id": 0, "start": 0.06, "end": 2.18, "speaker": "speaker_0",
      "text": "…", "translated": "Ms Sayani Ghosh, please speak.",
      "slotEnd": 2.18, "ttsDuration": 2.12, "speed": 1,
      "atempo": 0.8019, "drift": 0, "edited": false }
  ],

  "metrics": { "maxDrift": 0.428, "medianDrift": 0, "segmentsOverSpeed": 2,
               "segmentsTotal": 8, "wallTime": 19.88 },
  "usage": { "sttCost": 0.0018, "ttsCost": 0.0424, "translateCost": 0.0017,
             "ttsCharacters": 424 },
  "error": null
}
```

Per-segment fields worth reading:

- **`atempo`** — the rate applied. Above 1 the line was sped up to fit; below 1
  it was slowed so it would not finish before the original speaker did.
- **`drift`** — seconds of speech that could not be fitted and were cut. Nonzero
  means the line was longer than its slot even at maximum rate.
- **`slotEnd`** — where this line's audio is allowed to run to, which is the
  next speaker's first sample if someone interrupts.

---

### `GET /api/jobs/{jobId}/events`

Server-sent events. Emits a `snapshot` immediately, then one event per stage
transition, and completes when the job reaches `done` or `error`.

```
data: {"event":"snapshot","job":{…}}
data: {"event":"stage","stage":"synthesize","status":"running","progress":0.625}
data: {"event":"job","status":"done"}
```

**The stream closes on completion.** A later re-dub publishes into a closed
connection, so clients must also poll `GET /api/jobs/{jobId}` while the job is
busy — otherwise the UI sits there looking like nothing happened.

---

### `POST /api/jobs/{jobId}/speakers/confirm`

Set who is who, then run the rest of the job. Valid while `awaiting_speakers`.
Nothing has been synthesized yet, so correcting a speaker here costs nothing;
correcting it after the render means paying for the voiceover twice.

```json
{
  "speakers": [
    { "id": "speaker_0", "gender": "male" },
    { "id": "speaker_1", "gender": "male", "voice_id": "IKne3meq..." },
    { "id": "speaker_2", "gender": "female" }
  ]
}
```

`voice_id` is optional — omit it and a distinct voice matching that gender is
chosen automatically. Returns the updated job.

---

### `GET /api/jobs/{jobId}/speakers/{speakerId}/sample`

A few seconds of that speaker's **original** voice, as `audio/wav`, so the
gender call can be made by ear rather than from a number.

---

### `PATCH /api/jobs/{jobId}/speakers/{speakerId}`

Change one speaker's gender or voice after the render. Re-records **only that
speaker's lines**; everyone else is reused from cache.

```json
{ "gender": "female" }
{ "voice_id": "EXAVITQu..." }
{ "gender": "female", "voice_id": "EXAVITQu..." }
```

Changing gender without naming a voice re-picks one for the new gender. Returns
the job with `synthesize`, `assemble` and `mux` reset to `pending`; watch the
stream or poll until `done`.

---

### `PATCH /api/jobs/{jobId}/segments/{segmentId}`

Edit one translated line. Re-records only that line.

```json
{ "translated": "The government announced the decision today." }
```

---

### `POST /api/jobs/{jobId}/redub`

Re-render without changing anything. Rarely needed — everything is cached, so
this mostly just rebuilds `dubbed.mp4`.

---

### `GET /api/jobs/{jobId}/media/{kind}`

Stream a file. Supports range requests, which the video players need to seek.

| kind | What |
|---|---|
| `original` | The uploaded video |
| `dubbed` | The finished dub — **the output** |
| `dub` | The dubbed audio track alone |
| `audio` | Extracted original audio, 16 kHz mono |
| `bed` | Background music/effects (silent unless separation is on) |
| `vocals` | Isolated original speech |

### `GET /api/jobs/{jobId}/tts/{segmentId}`

The rendered voiceover clip for one line, as `audio/wav`.

### `GET /api/jobs/{jobId}/export/{kind}`

`srt` (original subtitles), `srt-translated`, or `json` (the whole job).

### `DELETE /api/jobs/{jobId}`

Deletes the job and everything it produced. Not reversible.

---

## Voices

### `GET /api/voices`

Every voice on the account, merged with your own favourites and usage history.

```json
[{
  "voiceId": "CwhRBWXz...",
  "name": "Roger - Laid-Back, Casual, Resonant",
  "gender": "male", "accent": "american", "age": "middle-aged",
  "useCase": "narration", "category": "premade",
  "previewUrl": "https://…",
  "favorite": true, "lastUsed": "2026-09-17T09:12:03.000Z", "useCount": 4
}]
```

Sort client-side on `favorite`, then `lastUsed`, to get favourites first and
recently used next.

### `PUT /api/voices/{voiceId}/favorite`

```json
{ "favorite": true }
```

Returns the refreshed catalog.

### `POST /api/voices/{voiceId}/used`

Record a manual pick so it surfaces under "recently used". Returns the catalog.

---

## Health

### `GET /api/health`

```json
{
  "ok": true,
  "elevenlabs_key": true,
  "openai_key": true,
  "openai_model": "gpt-5.6-terra",
  "separation_backend": "none"
}
```

Use as the container health check. The key flags are the fastest way to tell a
misconfigured deploy from a broken one.

---

## Errors

Standard NestJS error bodies.

| Status | When |
|---|---|
| `400` | Missing file, bad enum, unknown voice ID |
| `404` | Unknown job, segment, speaker, media kind or export kind |

A stage failing does **not** produce an HTTP error — the upload already
returned. The job's `status` becomes `error` and `job.error` names the stage:

```json
{ "status": "error", "error": "transcribe: ELEVENLABS_API_KEY is not set" }
```

So a client must check `status` on every poll, not just HTTP codes.

---

## Cost

Roughly **$0.046 for a 30-second clip** (measured), about **$0.54 for five
minutes**. Voiceover is ~85% of it, which is why editing one line re-records
only that line. `usage` on the job carries the real figures, not an estimate.
