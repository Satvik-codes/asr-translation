from __future__ import annotations

import asyncio
import json
import shutil
import threading
from pathlib import Path

from fastapi import APIRouter, BackgroundTasks, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse, PlainTextResponse, StreamingResponse
from pydantic import BaseModel

from .. import preferences
from ..models import Job, REDUB_STAGES
from ..pipeline import assemble, media, runner, voices
from ..store import bus, job_dir, list_jobs, load_job, new_job_id, path_for, save_job, tts_path

router = APIRouter()

MEDIA_FILES = {
    "original": None,  # resolved from the job's filename suffix
    "dubbed": "dubbed.mp4",
    "dub": "dub.wav",
    "audio": "audio.wav",
    "bed": "bed.wav",
    "vocals": "vocals.wav",
}


def _get(job_id: str) -> Job:
    job = load_job(job_id)
    if job is None:
        raise HTTPException(404, f"unknown job {job_id}")
    return job


def _run_async(job_id: str, only: list[str] | None = None) -> None:
    """The pipeline is blocking (ffmpeg + HTTP), so run it on a worker thread.

    Must be a real thread: sync endpoints run in a worker thread with no
    running event loop, so asyncio.create_task() here raised RuntimeError and
    every PATCH/POST returned 500.
    """
    thread = threading.Thread(target=runner.run_job, args=(job_id, only), daemon=True)
    thread.start()


@router.get("/voices")
def get_voices() -> list[dict]:
    return voices.catalog_for_ui()


class FavoritePatch(BaseModel):
    favorite: bool


@router.put("/voices/{voice_id}/favorite")
def set_favorite(voice_id: str, patch: FavoritePatch) -> list[dict]:
    known = {v["voice_id"] for v in voices.catalog_for_ui()}
    if voice_id not in known:
        raise HTTPException(404, f"unknown voice {voice_id}")
    preferences.set_favorite(voice_id, patch.favorite)
    return voices.catalog_for_ui()


@router.post("/voices/{voice_id}/used")
def mark_used(voice_id: str) -> list[dict]:
    """Record a manual pick so it surfaces under 'recently used'."""
    preferences.record_usage([voice_id])
    return voices.catalog_for_ui()


@router.get("/jobs")
def get_jobs() -> list[dict]:
    return list_jobs()


@router.post("/jobs")
async def create_job(
    background: BackgroundTasks,
    file: UploadFile,
    target_language: str = Form("hi"),
    speakers: int | None = Form(None),
    confirm_speakers: bool = Form(True),
    preferred_voices: str = Form(""),
) -> dict:
    if target_language not in ("hi", "en"):
        raise HTTPException(400, "target_language must be 'hi' or 'en'")

    # Comma-separated voice IDs in speaker order; empty slots mean auto-assign.
    preferred = [v.strip() for v in preferred_voices.split(",")]
    if any(preferred):
        known = {v["voice_id"] for v in voices.catalog_for_ui()}
        unknown = [v for v in preferred if v and v not in known]
        if unknown:
            raise HTTPException(400, f"unknown voice(s): {', '.join(unknown)}")

    job = Job(
        id=new_job_id(),
        filename=file.filename or "upload.mp4",
        target_language=target_language,
        speaker_hint=speakers or None,
        confirm_speakers=confirm_speakers,
        preferred_voices=preferred,
    )
    job_dir(job.id)

    dest = runner.source_path(job)
    with dest.open("wb") as out:
        shutil.copyfileobj(file.file, out)
    save_job(job)

    _run_async(job.id)
    return {"id": job.id, "status": job.status}


@router.get("/jobs/{job_id}")
def get_job(job_id: str) -> Job:
    return _get(job_id)


@router.get("/jobs/{job_id}/events")
async def job_events(job_id: str) -> StreamingResponse:
    job = _get(job_id)
    queue = bus.subscribe(job_id)

    async def stream():
        # Send current state first so a client that connects late is not blank.
        yield f"data: {json.dumps({'event': 'snapshot', 'job': job.model_dump()})}\n\n"
        try:
            while True:
                try:
                    event = await asyncio.wait_for(queue.get(), timeout=15.0)
                except asyncio.TimeoutError:
                    yield ": keepalive\n\n"
                    continue
                yield f"data: {json.dumps(event)}\n\n"
                if event.get("event") == "job" and event.get("status") in ("done", "error"):
                    break
        finally:
            bus.unsubscribe(job_id, queue)

    return StreamingResponse(
        stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


class SegmentPatch(BaseModel):
    translated: str


@router.patch("/jobs/{job_id}/segments/{segment_id}")
def patch_segment(job_id: str, segment_id: int, patch: SegmentPatch) -> Job:
    job = _get(job_id)
    segment = next((s for s in job.segments if s.id == segment_id), None)
    if segment is None:
        raise HTTPException(404, f"unknown segment {segment_id}")

    segment.translated = patch.translated
    segment.edited = True
    runner.reset_stages(job, REDUB_STAGES)
    save_job(job)

    _run_async(job_id, REDUB_STAGES)
    return job


class SpeakerPatch(BaseModel):
    gender: str | None = None
    voice_id: str | None = None


@router.patch("/jobs/{job_id}/speakers/{speaker_id}")
def patch_speaker(job_id: str, speaker_id: str, patch: SpeakerPatch) -> Job:
    job = _get(job_id)
    speaker = job.speaker(speaker_id)
    if speaker is None:
        raise HTTPException(404, f"unknown speaker {speaker_id}")

    # Gender and voice can be sent together — handle atomically so a
    # gender+voice change doesn't briefly clear the voice then repick.
    if patch.gender:
        if patch.gender not in ("male", "female", "unknown"):
            raise HTTPException(400, "gender must be male, female or unknown")
        speaker.gender = patch.gender
        speaker.overridden = True  # manual correction must survive profile re-runs
        speaker.gender_confidence = 1.0 if patch.gender != "unknown" else 0.0
        # Gender change invalidates voice unless caller also supplies a voice.
        if not patch.voice_id:
            speaker.voice_id = None
            speaker.voice_name = None
            # keep overridden=True for gender, voice will be auto-picked below

    if patch.voice_id:
        catalog = {v["voice_id"]: v for v in voices.catalog_for_ui()}
        chosen = catalog.get(patch.voice_id)
        if not chosen:
            raise HTTPException(400, f"unknown voice {patch.voice_id}")
        speaker.voice_id = chosen["voice_id"]
        speaker.voice_name = chosen["name"]
        speaker.overridden = True
        preferences.record_usage([chosen["voice_id"]])

    if not speaker.voice_id:
        # Only re-assign this speaker, not every speaker — avoids shuffling
        # other speakers' voices when one gender is corrected.
        taken: set[str] = {s.voice_id for s in job.speakers if s.voice_id and s.id != speaker.id}
        candidates = voices._pool(speaker.gender if speaker.gender != "unknown" else "male", job.target_language)
        # Prefer unused voices
        choice = next((v for v in candidates if v["voice_id"] not in taken), None)
        if choice is None:
            all_voices = voices.fetch_voices()
            choice = next((v for v in all_voices if v["voice_id"] not in taken), None)
            if choice is None:
                choice = candidates[0] if candidates else (all_voices[0] if all_voices else None)
            if choice is None:
                raise HTTPException(500, "no voices available for assignment")
        speaker.voice_id = choice["voice_id"]
        speaker.voice_name = choice["name"]
        # gender-override stays True, but voice is auto-picked not manually
        # (still sticky for gender, voice can be re-picked if gender changes again
        # unless user explicitly picks a voice).

    runner.reset_stages(job, REDUB_STAGES)
    save_job(job)

    _run_async(job_id, REDUB_STAGES)
    return job


class SpeakerChoice(BaseModel):
    id: str
    gender: str
    voice_id: str | None = None


class ConfirmSpeakers(BaseModel):
    speakers: list[SpeakerChoice]


@router.post("/jobs/{job_id}/speakers/confirm")
def confirm_speakers(job_id: str, body: ConfirmSpeakers) -> Job:
    """Accept the user's verdict on who is who, then run the rest of the job.

    Nothing has been synthesized at this point, so correcting a speaker here
    costs nothing - unlike fixing it after the render, which pays for TTS twice.
    """
    job = _get(job_id)
    catalog = {v["voice_id"]: v for v in voices.catalog_for_ui()}

    for choice in body.speakers:
        speaker = job.speaker(choice.id)
        if speaker is None:
            raise HTTPException(404, f"unknown speaker {choice.id}")
        if choice.gender not in ("male", "female", "unknown"):
            raise HTTPException(400, "gender must be male, female or unknown")

        if speaker.gender != choice.gender:
            speaker.gender = choice.gender
            speaker.gender_confidence = 1.0
            speaker.overridden = True
            speaker.voice_id = None  # let assignment repick for the new gender
            speaker.voice_name = None

        if choice.voice_id:
            chosen = catalog.get(choice.voice_id)
            if not chosen:
                raise HTTPException(400, f"unknown voice {choice.voice_id}")
            speaker.voice_id = chosen["voice_id"]
            speaker.voice_name = chosen["name"]
            speaker.overridden = True
            preferences.record_usage([chosen["voice_id"]])

    job.speakers_confirmed = True
    job.status = "running"
    save_job(job)

    _run_async(job_id)
    return job


@router.get("/jobs/{job_id}/speakers/{speaker_id}/sample")
def speaker_sample(job_id: str, speaker_id: str) -> FileResponse:
    """A few seconds of this speaker's original voice, so the call is made by ear."""
    job = _get(job_id)
    speaker = job.speaker(speaker_id)
    if speaker is None or speaker.sample_start is None:
        raise HTTPException(404, "no sample for this speaker")

    clip = path_for(job_id, f"sample_{speaker_id}.wav")
    if not clip.exists():
        source = path_for(job_id, "audio.wav")
        if not source.exists():
            raise HTTPException(404, "audio not extracted yet")
        media.slice_audio(source, clip, speaker.sample_start, speaker.sample_end or (speaker.sample_start + 5.0))

    return FileResponse(clip, media_type="audio/wav")


@router.post("/jobs/{job_id}/redub")
def post_redub(job_id: str) -> dict:
    job = _get(job_id)
    runner.reset_stages(job, REDUB_STAGES)
    save_job(job)
    _run_async(job_id, REDUB_STAGES)
    return {"id": job_id, "status": "running"}


@router.get("/jobs/{job_id}/media/{kind}")
def get_media(job_id: str, kind: str) -> FileResponse:
    job = _get(job_id)
    if kind not in MEDIA_FILES:
        raise HTTPException(404, f"unknown media {kind}")

    path = runner.source_path(job) if kind == "original" else path_for(job_id, MEDIA_FILES[kind])
    if not path.exists():
        raise HTTPException(404, f"{kind} is not ready yet")

    # FileResponse handles Range requests, which the video players need to seek.
    return FileResponse(path, filename=path.name)


@router.get("/jobs/{job_id}/tts/{segment_id}")
def get_tts_clip(job_id: str, segment_id: int) -> FileResponse:
    _get(job_id)
    path = tts_path(job_id, segment_id)
    if not path.exists():
        raise HTTPException(404, "clip not rendered")
    return FileResponse(path, media_type="audio/wav")


@router.get("/jobs/{job_id}/export/{kind}")
def export(job_id: str, kind: str):
    job = _get(job_id)

    if kind == "json":
        return job
    if kind == "srt":
        return PlainTextResponse(
            assemble.to_srt(job.segments, translated=False), media_type="text/plain"
        )
    if kind == "srt-translated":
        return PlainTextResponse(
            assemble.to_srt(job.segments, translated=True), media_type="text/plain"
        )
    raise HTTPException(404, f"unknown export {kind}")


@router.delete("/jobs/{job_id}")
def delete_job(job_id: str) -> dict:
    _get(job_id)
    shutil.rmtree(Path(job_dir(job_id)), ignore_errors=True)
    return {"deleted": job_id}
