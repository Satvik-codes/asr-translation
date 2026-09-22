from __future__ import annotations

import hashlib
import json
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import httpx
import numpy as np
import soundfile as sf

from ..config import get_settings
from ..models import Segment, Speaker
from ..store import tts_path
from .media import SAMPLE_RATE
from .timeline import compute_slots

TTS_URL = "https://api.elevenlabs.io/v1/text-to-speech/{voice_id}"

VOICE_SETTINGS = {
    "stability": 0.45,        # news delivery wants some expressiveness, not monotone
    "similarity_boost": 0.8,
    "style": 0.0,
    "use_speaker_boost": True,
}


class TTSError(RuntimeError):
    pass


def _fingerprint(text: str, voice_id: str, model: str, speed: float) -> str:
    raw = f"{text}|{voice_id}|{model}|{speed:.3f}".encode("utf-8")
    return hashlib.sha256(raw).hexdigest()[:16]


def synthesize(
    text: str,
    voice_id: str,
    model: str,
    speed: float,
    dest: Path,
    client: httpx.Client | None = None,
) -> float:
    """Render one segment to a 24 kHz mono wav. Returns its duration in seconds.

    Retries transient failures rather than waiting out a long timeout: a stalled
    request used to hang a whole re-dub with nothing visible on screen.
    """
    settings = get_settings()
    if not settings.elevenlabs_api_key:
        raise TTSError("ELEVENLABS_API_KEY is not set")

    body = {
        "text": text,
        "model_id": model,
        "voice_settings": {**VOICE_SETTINGS, "speed": round(speed, 3)},
    }
    request = {
        "url": TTS_URL.format(voice_id=voice_id),
        "headers": {
            "xi-api-key": settings.elevenlabs_api_key,
            "Content-Type": "application/json",
        },
        "params": {"output_format": f"pcm_{SAMPLE_RATE}"},
        "json": body,
    }

    owned = client is None
    http = client or httpx.Client(timeout=settings.tts_timeout)
    try:
        last: Exception | None = None
        for attempt in range(settings.tts_retries + 1):
            try:
                resp = http.post(**request)
            except (httpx.TimeoutException, httpx.TransportError) as exc:
                last = exc
                if attempt < settings.tts_retries:
                    time.sleep(1.5 * (attempt + 1))
                    continue
                raise TTSError(f"TTS request failed after retries: {exc}") from exc

            # Rate limiting and upstream hiccups are worth another go; a 400 is not.
            if resp.status_code in (429, 500, 502, 503, 504) and attempt < settings.tts_retries:
                time.sleep(1.5 * (attempt + 1))
                continue
            if resp.status_code >= 400:
                raise TTSError(f"TTS returned {resp.status_code}: {resp.text[:400]}")

            pcm = np.frombuffer(resp.content, dtype="<i2")
            if pcm.size == 0:
                raise TTSError("TTS returned no audio")

            sf.write(str(dest), pcm, SAMPLE_RATE, subtype="PCM_16")
            return pcm.size / SAMPLE_RATE

        raise TTSError(f"TTS request failed: {last}")
    finally:
        if owned:
            http.close()


def target_seconds(slot, tail_pad: float = 0.0) -> float:
    """The window synthesis should aim at.

    The same target assembly uses, including the tail allowance, so the render
    arrives near the right length instead of being corrected twice.
    """
    if slot.preferred <= 0:
        return slot.hard
    return min(slot.preferred + tail_pad, slot.hard)


def _cached(meta_path: Path, dest: Path, fingerprint: str) -> dict | None:
    """A previous render of exactly this text, voice and model, if there is one."""
    if not (meta_path.exists() and dest.exists()):
        return None
    try:
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        return None
    return meta if meta.get("fingerprint") == fingerprint else None


def synthesize_all(
    job_id: str,
    segments: list[Segment],
    speakers: list[Speaker],
    total_duration: float,
    model: str,
    on_progress=None,
) -> int:
    """Synthesize every segment, aiming each render at its slot.

    Segments are independent, so the ones that actually need rendering go out
    concurrently over a shared connection pool. Rendering them one at a time was
    what made changing a single speaker's voice feel like the job had hung: a
    fifty-line video meant fifty sequential round trips, each able to stall for
    the full request timeout.

    Anything whose text, voice and model are unchanged is reused from the last
    render, so switching one speaker only pays for that speaker's lines.
    """
    settings = get_settings()
    voice_by_speaker = {s.id: s for s in speakers}
    slots = compute_slots(segments, total_duration)

    pending: list[tuple[Segment, Speaker, float, Path, Path, str]] = []
    done = 0
    total = len(segments)

    for index, seg in enumerate(segments):
        text = (seg.translated or "").strip()
        dest = tts_path(job_id, seg.id)
        meta_path = dest.with_suffix(".json")
        seg.slot_end = round(slots[index].preferred_end, 4)

        if not text:
            seg.tts_duration = 0.0
            seg.speed = 1.0
            dest.unlink(missing_ok=True)
            meta_path.unlink(missing_ok=True)
            done += 1
            continue

        speaker = voice_by_speaker.get(seg.speaker)
        if not speaker or not speaker.voice_id:
            raise TTSError(f"no voice assigned for speaker {seg.speaker}")

        fingerprint = _fingerprint(text, speaker.voice_id, model, 1.0)
        meta = _cached(meta_path, dest, fingerprint)
        if meta:
            seg.tts_duration = round(float(meta["duration"]), 3)
            seg.speed = round(float(meta.get("speed", 1.0)), 3)
            done += 1
            continue

        pending.append(
            (seg, speaker, target_seconds(slots[index], settings.tail_pad), dest, meta_path, fingerprint)
        )

    if on_progress:
        on_progress(done, total)

    if not pending:
        return 0

    characters = 0
    counter = threading.Lock()

    def render(job) -> int:
        nonlocal done, characters
        seg, speaker, target, dest, meta_path, fingerprint = job

        duration = synthesize(seg.translated.strip(), speaker.voice_id, model, 1.0, dest, client)
        used = len(seg.translated.strip())
        speed = 1.0

        # Correct the rate in whichever direction it is wrong. Asking the voice
        # itself to speak slower or faster sounds far better than stretching
        # finished audio, and a short line used to be padded with silence
        # instead - which is what made the dub stop while the speaker was still
        # talking.
        if target > 0:
            ratio = duration / target
            if ratio > 1.05:
                speed = min(ratio, settings.tts_speed_max)
            elif ratio < 0.95:
                speed = max(ratio, settings.tts_speed_min)

            if abs(speed - 1.0) > 0.005:
                duration = synthesize(
                    seg.translated.strip(), speaker.voice_id, model, speed, dest, client
                )
                used += len(seg.translated.strip())

        meta_path.write_text(
            json.dumps({"fingerprint": fingerprint, "duration": duration, "speed": speed}),
            encoding="utf-8",
        )
        seg.tts_duration = round(duration, 3)
        seg.speed = round(speed, 3)

        with counter:
            done += 1
            characters += used
            if on_progress:
                on_progress(done, total)
        return used

    workers = max(1, min(settings.tts_concurrency, len(pending)))
    with httpx.Client(
        timeout=settings.tts_timeout,
        limits=httpx.Limits(max_connections=workers, max_keepalive_connections=workers),
    ) as client:
        with ThreadPoolExecutor(max_workers=workers) as pool:
            # list() re-raises the first failure, so a broken key or voice stops
            # the job instead of silently producing a half-rendered dub.
            list(pool.map(render, pending))

    return characters
