from __future__ import annotations

import hashlib
import json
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


def synthesize(text: str, voice_id: str, model: str, speed: float, dest: Path) -> float:
    """Render one segment to a 24 kHz mono wav. Returns its duration in seconds."""
    settings = get_settings()
    if not settings.elevenlabs_api_key:
        raise TTSError("ELEVENLABS_API_KEY is not set")

    body = {
        "text": text,
        "model_id": model,
        "voice_settings": {**VOICE_SETTINGS, "speed": round(speed, 3)},
    }

    with httpx.Client(timeout=settings.request_timeout) as client:
        resp = client.post(
            TTS_URL.format(voice_id=voice_id),
            headers={
                "xi-api-key": settings.elevenlabs_api_key,
                "Content-Type": "application/json",
            },
            params={"output_format": f"pcm_{SAMPLE_RATE}"},
            json=body,
        )

    if resp.status_code >= 400:
        raise TTSError(f"TTS returned {resp.status_code}: {resp.text[:400]}")

    pcm = np.frombuffer(resp.content, dtype="<i2")
    if pcm.size == 0:
        raise TTSError("TTS returned no audio")

    sf.write(str(dest), pcm, SAMPLE_RATE, subtype="PCM_16")
    return pcm.size / SAMPLE_RATE


def target_seconds(slot) -> float:
    """The window synthesis should aim at: the original speaker's own turn."""
    return slot.preferred if slot.preferred > 0 else slot.hard


def synthesize_all(
    job_id: str,
    segments: list[Segment],
    speakers: list[Speaker],
    total_duration: float,
    model: str,
    on_progress=None,
) -> int:
    """Synthesize every segment, aiming each render at its slot.

    A render that already lands near the right length needs little or no tempo
    correction later, and asking the voice to speak faster sounds better than
    stretching finished audio. Anything still out of range is handled by atempo
    during assembly, which is also where the hard boundaries are enforced.
    """
    settings = get_settings()
    voice_by_speaker = {s.id: s for s in speakers}
    slots = compute_slots(segments, total_duration)
    characters = 0

    for index, seg in enumerate(segments):
        text = (seg.translated or "").strip()
        dest = tts_path(job_id, seg.id)
        meta_path = dest.with_suffix(".json")

        if not text:
            seg.tts_duration = 0.0
            seg.speed = 1.0
            dest.unlink(missing_ok=True)
            meta_path.unlink(missing_ok=True)
            continue

        speaker = voice_by_speaker.get(seg.speaker)
        if not speaker or not speaker.voice_id:
            raise TTSError(f"no voice assigned for speaker {seg.speaker}")

        slot = slots[index]
        target = target_seconds(slot)
        seg.slot_end = round(slot.preferred_end, 4)

        # Reuse an identical previous render - this is what makes editing one
        # line cheap instead of re-rendering the whole video.
        fingerprint = _fingerprint(text, speaker.voice_id, model, 1.0)
        cached = None
        if meta_path.exists() and dest.exists():
            try:
                cached = json.loads(meta_path.read_text(encoding="utf-8"))
            except json.JSONDecodeError:
                cached = None

        if cached and cached.get("fingerprint") == fingerprint:
            duration = float(cached["duration"])
            speed = float(cached.get("speed", 1.0))
        else:
            duration = synthesize(text, speaker.voice_id, model, 1.0, dest)
            characters += len(text)
            speed = 1.0

            # Overshooting its own turn is the common case for Hindi over
            # Tamil; nudge the voice faster before atempo has to.
            if target > 0 and duration / target > 1.05:
                speed = min(duration / target, settings.tts_speed_max)
                if speed > 1.005:
                    duration = synthesize(text, speaker.voice_id, model, speed, dest)
                    characters += len(text)

            meta_path.write_text(
                json.dumps({"fingerprint": fingerprint, "duration": duration, "speed": speed}),
                encoding="utf-8",
            )

        seg.tts_duration = round(duration, 3)
        seg.speed = round(speed, 3)

        if on_progress:
            on_progress(index + 1, len(segments))

    return characters
