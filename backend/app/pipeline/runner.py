from __future__ import annotations

import json
import shutil
import threading
import time
import traceback
from contextlib import contextmanager
from pathlib import Path

from ..config import (
    OPENAI_USD_PER_1M,
    SCRIBE_USD_PER_HOUR,
    TTS_USD_PER_1K_CHARS,
    get_settings,
)
from .. import preferences
from ..models import Job, REDUB_STAGES, Stage, _now
from ..store import bed_path, bus, job_dir, load_job, new_job_id, path_for, save_job, vocals_path
from . import asr, assemble, gender, media, separation, translate, tts, voices


class StageFailed(RuntimeError):
    pass


_run_locks: dict[str, threading.Lock] = {}
_run_locks_guard = threading.Lock()


def _job_lock(job_id: str) -> threading.Lock:
    with _run_locks_guard:
        return _run_locks.setdefault(job_id, threading.Lock())


def _emit(job: Job, event: str, **extra) -> None:
    bus.publish(job.id, {"event": event, "job_id": job.id, **extra})


@contextmanager
def _stage(job: Job, name: str):
    stage: Stage = job.stage(name)
    stage.status = "running"
    stage.started_at = _now()
    stage.error = None
    save_job(job)
    _emit(job, "stage", stage=name, status="running")

    started = time.monotonic()
    try:
        yield stage
    except Exception as exc:
        stage.status = "error"
        stage.error = str(exc)
        stage.ended_at = _now()
        stage.duration = round(time.monotonic() - started, 2)
        job.status = "error"
        job.error = f"{name}: {exc}"
        save_job(job)
        _emit(job, "stage", stage=name, status="error", error=str(exc))
        raise StageFailed(str(exc)) from exc

    stage.status = "done"
    stage.ended_at = _now()
    stage.duration = round(time.monotonic() - started, 2)
    save_job(job)
    _emit(job, "stage", stage=name, status="done", duration=stage.duration)


def _recost(job: Job) -> None:
    settings = get_settings()
    usage = job.usage
    usage.stt_cost = round(usage.stt_seconds / 3600.0 * SCRIBE_USD_PER_HOUR, 4)
    usage.tts_cost = round(
        usage.tts_characters
        / 1000.0
        * TTS_USD_PER_1K_CHARS.get(settings.tts_model_final, 0.10),
        4,
    )
    rate_in, rate_out = OPENAI_USD_PER_1M.get(settings.openai_model, (2.0, 12.0))
    usage.translate_cost = round(
        usage.translate_input_tokens / 1_000_000 * rate_in
        + usage.translate_output_tokens / 1_000_000 * rate_out,
        4,
    )


def _record_speaking_rates(job: Job) -> None:
    """Learn how fast each voice actually speaks, for the next job's budgets.

    Aggregated per voice rather than written per render: the budget only needs
    to be roughly right, and one file write per job beats one per line.
    """
    totals: dict[str, list[float]] = {}
    voices_by_speaker = {s.id: s.voice_id for s in job.speakers}

    for segment in job.segments:
        voice_id = voices_by_speaker.get(segment.speaker)
        text = (segment.translated or "").strip()
        # A clip that was sped up or slowed reflects that rate, not the voice's
        # natural one, so only untouched renders are measured.
        if not voice_id or not text or not segment.tts_duration:
            continue
        if abs((segment.speed or 1.0) - 1.0) > 0.005:
            continue
        chars, seconds = totals.setdefault(voice_id, [0.0, 0.0])
        totals[voice_id] = [chars + len(text), seconds + segment.tts_duration]

    for voice_id, (chars, seconds) in totals.items():
        preferences.record_speaking_rate(
            voice_id, job.target_language, int(chars), seconds
        )


def source_path(job: Job) -> Path:
    suffix = Path(job.filename).suffix or ".mp4"
    return path_for(job.id, "source" + suffix)


def run_job(job_id: str, only: list[str] | None = None) -> Job:
    """Run the pipeline. `only` restricts it to a subset, used for re-dubs.

    Serialized per job: rapid successive PATCHes queue instead of running two
    pipelines over the same job dir (which corrupted job.json via concurrent
    atomic saves). Each queued run loads the latest saved state on entry.
    """
    with _job_lock(job_id):
        return _run_job_locked(job_id, only)


def _run_job_locked(job_id: str, only: list[str] | None) -> Job:
    job = load_job(job_id)
    if job is None:
        raise ValueError(f"unknown job {job_id}")

    settings = get_settings()
    wanted = set(only) if only else None
    job.status = "running"
    job.error = None
    save_job(job)
    _emit(job, "job", status="running")

    started = time.monotonic()

    def should_run(name: str) -> bool:
        return wanted is None or name in wanted

    source = source_path(job)
    audio = path_for(job.id, "audio.wav")
    dub = path_for(job.id, "dub.wav")
    dubbed = path_for(job.id, "dubbed.mp4")

    try:
        if should_run("ingest"):
            with _stage(job, "ingest") as stage:
                summary = media.probe_summary(media.probe(source))
                path_for(job.id, "probe.json").write_text(
                    json.dumps(summary, indent=2), encoding="utf-8"
                )
                job.duration = round(summary["duration"], 3)
                stage.message = (
                    f"{job.duration:.1f}s, {summary.get('width')}x{summary.get('height')}"
                )
                if not summary["has_audio"]:
                    raise RuntimeError("this file has no audio track")

        if should_run("extract"):
            with _stage(job, "extract") as stage:
                media.extract_audio(source, audio)
                stage.message = "16 kHz mono"

        if should_run("separate"):
            with _stage(job, "separate") as stage:
                result = separation.separate(source, bed_path(job.id), vocals_path(job.id))
                job.separation_method = result["method"]
                job.separation_degraded = result["degraded"]
                stage.message = result["detail"]

        if should_run("transcribe"):
            with _stage(job, "transcribe") as stage:
                payload = asr.transcribe(audio, job.speaker_hint)
                job.segments = asr.words_to_segments(payload)
                job.source_language = payload.get("language_code")
                job.usage.stt_seconds = job.duration or 0.0
                found = len({s.speaker for s in job.segments})
                stage.message = (
                    f"{len(job.segments)} segments, {found} speakers, "
                    f"language {job.source_language}"
                )
                _emit(
                    job,
                    "partial",
                    segments=len(job.segments),
                    language=job.source_language,
                    speakers=found,
                )

        if should_run("profile"):
            with _stage(job, "profile") as stage:
                existing = {s.id: s for s in job.speakers}
                # Gender is measured on the isolated vocals; pitch through a
                # music bed is what made the old estimates unreliable.
                vocals = vocals_path(job.id)
                job.speakers = gender.profile_speakers(
                    vocals if vocals.exists() else audio, job.segments
                )
                # Keep any manual gender/voice choices across a re-run.
                for speaker in job.speakers:
                    prior = existing.get(speaker.id)
                    if prior and prior.overridden:
                        speaker.gender = prior.gender
                        speaker.voice_id = prior.voice_id
                        speaker.voice_name = prior.voice_name
                        speaker.overridden = True
                stage.message = (
                    f"{len(job.speakers)} speaker(s): "
                    + ", ".join(s.label for s in job.speakers)
                )

        # Everything above is cheap and reversible. Everything below spends
        # money on TTS and bakes a voice into the render, so this is the right
        # place to stop and let the user check who is who.
        #
        # Unless there is nothing left to ask. One speaker with a voice already
        # pinned to them means the only decision the confirmation screen exists
        # to collect has been made on the upload form - gender no longer matters
        # once the voice itself is chosen, so stopping would just be a click.
        nothing_to_confirm = (
            len(job.speakers) == 1
            and bool(job.preferred_voices)
            and bool(job.preferred_voices[0])
        )
        if (
            job.confirm_speakers
            and not job.speakers_confirmed
            and not nothing_to_confirm
            and should_run("translate")
        ):
            job.status = "awaiting_speakers"
            save_job(job)
            _emit(job, "job", status="awaiting_speakers")
            return job

        if should_run("assign"):
            with _stage(job, "assign") as stage:
                pinned = voices.apply_preferred_voices(job.speakers, job.preferred_voices)
                voices.assign_voices(job.speakers, job.target_language)
                preferences.record_usage([s.voice_id for s in job.speakers if s.voice_id])
                stage.message = ", ".join(
                    f"{s.label} -> {s.voice_name}" for s in job.speakers
                )
                if pinned:
                    stage.message += f" ({pinned} pre-selected)"

        if should_run("translate"):
            with _stage(job, "translate") as stage:
                used = translate.translate_segments(
                    job.segments, job.speakers, job.source_language, job.target_language
                )
                job.usage.translate_input_tokens += used["input"]
                job.usage.translate_output_tokens += used["output"]
                stage.message = f"{len(job.segments)} segments into {job.target_language}"

        if should_run("synthesize"):
            with _stage(job, "synthesize") as stage:

                last_saved = [0.0]

                def progress(done: int, total: int) -> None:
                    fraction = round(done / total, 3) if total else 1.0
                    stage.progress = fraction
                    stage.message = f"{done} of {total} lines"
                    _emit(
                        job,
                        "stage",
                        stage="synthesize",
                        status="running",
                        progress=fraction,
                    )
                    # Persist at most once a second: the UI polls job.json, but
                    # writing it on every segment would thrash the disk.
                    now = time.monotonic()
                    if now - last_saved[0] > 1.0:
                        last_saved[0] = now
                        save_job(job)

                characters = tts.synthesize_all(
                    job.id,
                    job.segments,
                    job.speakers,
                    job.duration or 0.0,
                    settings.tts_model_final,
                    on_progress=progress,
                )
                job.usage.tts_characters += characters
                _record_speaking_rates(job)
                stage.message = f"{characters} characters synthesized"

        if should_run("assemble"):
            with _stage(job, "assemble") as stage:
                bed = bed_path(job.id)
                background = bed if bed.exists() else None
                job.metrics = assemble.assemble(
                    job.id, job.segments, job.duration or 0.0, dub,
                    background=background,
                )

                # Only now are the real durations known. Any line still stopping
                # well before its speaker did has too few words to stretch into
                # the slot, so it goes back for a fuller rendering once and is
                # re-rendered. The TTS cache means only those lines are paid for.
                short = [
                    seg
                    for seg in job.segments
                    if (seg.ends_early or 0.0) > settings.ends_early_retry
                    and not translate.is_terse(seg)
                ]
                if short:
                    used = translate.lengthen_segments(
                        short, job.speakers, job.source_language, job.target_language
                    )
                    job.usage.translate_input_tokens += used["input"]
                    job.usage.translate_output_tokens += used["output"]

                    job.usage.tts_characters += tts.synthesize_all(
                        job.id,
                        job.segments,
                        job.speakers,
                        job.duration or 0.0,
                        settings.tts_model_final,
                    )
                    _record_speaking_rates(job)
                    job.metrics = assemble.assemble(
                        job.id, job.segments, job.duration or 0.0, dub,
                        background=background,
                    )

                stage.message = (
                    f"max truncation {job.metrics.max_drift:.2f}s, "
                    f"{job.metrics.segments_over_speed} sped up, "
                    f"{job.metrics.segments_ending_early} ending early"
                )

        if should_run("mux"):
            with _stage(job, "mux") as stage:
                media.mux(source, dub, dubbed)
                stage.message = dubbed.name

        job.metrics.wall_time = round(time.monotonic() - started, 2)
        _recost(job)
        job.status = "done"
        save_job(job)
        _emit(job, "job", status="done")

    except StageFailed:
        _emit(job, "job", status="error", error=job.error)
    except Exception as exc:  # unexpected - still surface it to the UI
        job.status = "error"
        job.error = f"{exc}\n{traceback.format_exc(limit=3)}"
        save_job(job)
        _emit(job, "job", status="error", error=str(exc))

    return job


def reset_stages(job: Job, names: list[str]) -> None:
    for name in names:
        stage = job.stage(name)
        stage.status = "pending"
        stage.error = None
        stage.duration = None
        stage.message = None


def redub(job_id: str) -> Job:
    """Re-render after an edit. The TTS cache makes untouched segments free."""
    job = load_job(job_id)
    if job is None:
        raise ValueError(f"unknown job {job_id}")
    reset_stages(job, REDUB_STAGES)
    save_job(job)
    return run_job(job_id, only=REDUB_STAGES)


def create_job_from_file(path: Path, target_language: str, speakers: int | None) -> Job:
    job = Job(
        id=new_job_id(),
        filename=path.name,
        target_language=target_language,
        speaker_hint=speakers,
    )
    job_dir(job.id)
    shutil.copy(path, source_path(job))
    save_job(job)
    return job


def _cli() -> None:
    import argparse

    parser = argparse.ArgumentParser(description="Run the dubbing pipeline on a file")
    parser.add_argument("--file", help="video to dub")
    parser.add_argument("--lang", default="hi", choices=["hi", "en"])
    parser.add_argument("--speakers", type=int, default=None)
    parser.add_argument("--job", default=None, help="resume an existing job id")
    parser.add_argument("--only", default=None, help="comma-separated stages to run")
    args = parser.parse_args()

    only = args.only.split(",") if args.only else None

    if args.job:
        result = run_job(args.job, only=only)
    else:
        if not args.file:
            parser.error("--file is required unless --job is given")
        job = create_job_from_file(Path(args.file), args.lang, args.speakers)
        print(f"job {job.id}")
        result = run_job(job.id, only=only)

    print(
        json.dumps(
            {
                "status": result.status,
                "error": result.error,
                "segments": len(result.segments),
                "speakers": [
                    (s.label, s.gender, s.gender_confidence, s.voice_name)
                    for s in result.speakers
                ],
                "metrics": result.metrics.model_dump(),
                "cost_usd": round(result.usage.total_cost, 4),
            },
            indent=2,
            ensure_ascii=False,
        )
    )


if __name__ == "__main__":
    _cli()
