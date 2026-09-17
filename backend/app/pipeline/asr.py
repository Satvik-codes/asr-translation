from __future__ import annotations

import re
from pathlib import Path

import httpx

from ..config import get_settings
from ..models import Segment, Word

STT_URL = "https://api.elevenlabs.io/v1/speech-to-text"

# Segment splitting. Scribe returns a flat word stream, so we rebuild the
# speaker turns ourselves.
MAX_GAP = 0.7        # a pause longer than this ends a segment
SOFT_MAX_LEN = 12.0  # past this, break at the next sentence end
HARD_MAX_LEN = 20.0  # never let a segment exceed this
SENTENCE_END = re.compile(r"[.!?。।؟]\s*$")


class ASRError(RuntimeError):
    pass


def transcribe(audio: Path, speaker_hint: int | None = None) -> dict:
    settings = get_settings()
    if not settings.elevenlabs_api_key:
        raise ASRError("ELEVENLABS_API_KEY is not set")

    data = {
        "model_id": settings.stt_model,
        "diarize": "true",
        "timestamps_granularity": "word",
        "tag_audio_events": "true",
        # language_code is deliberately omitted so Scribe auto-detects the source.
        "temperature": "0",
        "seed": "42",
    }
    if speaker_hint:
        data["num_speakers"] = str(speaker_hint)

    with audio.open("rb") as fh:
        files = {"file": (audio.name, fh, "audio/wav")}
        with httpx.Client(timeout=settings.request_timeout) as client:
            resp = client.post(
                STT_URL,
                headers={"xi-api-key": settings.elevenlabs_api_key},
                data=data,
                files=files,
            )

    if resp.status_code >= 400:
        raise ASRError(f"Scribe returned {resp.status_code}: {resp.text[:400]}")
    return resp.json()


def _speaker_of(w: dict) -> str:
    return w.get("speaker_id") or "speaker_0"


def words_to_segments(payload: dict) -> list[Segment]:
    """Group Scribe's flat word stream into speaker turns.

    A new segment starts when the speaker changes, after a pause longer than
    MAX_GAP, or when the turn has run long enough that it should break at the
    next sentence boundary.
    """
    language = payload.get("language_code")
    words = [w for w in payload.get("words", []) if w.get("type") != "audio_event"]

    segments: list[Segment] = []
    buf: list[dict] = []

    def flush() -> None:
        nonlocal buf
        spoken = [w for w in buf if w.get("type") == "word"]
        if not spoken:
            buf = []
            return
        text = "".join(w.get("text", "") for w in buf).strip()
        if not text:
            buf = []
            return
        segments.append(
            Segment(
                id=len(segments),
                start=float(spoken[0].get("start") or 0.0),
                end=float(spoken[-1].get("end") or 0.0),
                speaker=_speaker_of(spoken[0]),
                text=text,
                language=language,
                words=[
                    Word(
                        text=w.get("text", ""),
                        start=w.get("start"),
                        end=w.get("end"),
                        speaker_id=w.get("speaker_id"),
                        logprob=w.get("logprob"),
                    )
                    for w in spoken
                ],
            )
        )
        buf = []

    for w in words:
        if w.get("type") == "spacing":
            if buf:
                buf.append(w)
            continue

        spoken = [x for x in buf if x.get("type") == "word"]
        if spoken:
            prev = spoken[-1]
            start = float(w.get("start") or 0.0)
            gap = start - float(prev.get("end") or 0.0)
            length = start - float(spoken[0].get("start") or 0.0)
            text_so_far = "".join(x.get("text", "") for x in buf)

            if (
                _speaker_of(w) != _speaker_of(prev)
                or gap > MAX_GAP
                or length > HARD_MAX_LEN
                or (length > SOFT_MAX_LEN and SENTENCE_END.search(text_so_far))
            ):
                flush()

        buf.append(w)

    flush()
    return segments
