from __future__ import annotations

from datetime import datetime, timezone
from typing import Literal

from pydantic import BaseModel, Field

Gender = Literal["male", "female", "unknown"]
StageStatus = Literal["pending", "running", "done", "error", "skipped"]

STAGES: list[str] = [
    "ingest",
    "extract",
    "separate",
    "transcribe",
    "profile",
    # Voices are chosen before translation so the character budget can be
    # calibrated against the rate that voice has actually been measured at.
    # Assignment depends only on the speakers, never on the translated text.
    "assign",
    "translate",
    "synthesize",
    "assemble",
    "mux",
]

# Stages re-run when the user edits a translation or swaps a voice.
REDUB_STAGES: list[str] = ["synthesize", "assemble", "mux"]

# Stages that must be re-done if the extracted audio changes.
STRIP_DEPENDENTS: list[str] = ["transcribe", "profile", "translate", "assign", "synthesize", "assemble", "mux"]

SPEAKER_COLORS = ["#2563eb", "#db2777", "#059669", "#d97706", "#7c3aed", "#dc2626"]


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


class Word(BaseModel):
    text: str
    start: float | None = None
    end: float | None = None
    speaker_id: str | None = None
    logprob: float | None = None


class Segment(BaseModel):
    id: int
    start: float
    end: float
    speaker: str
    text: str
    language: str | None = None
    words: list[Word] = Field(default_factory=list)

    translated: str | None = None
    edited: bool = False

    # Filled by assemble. `slot_end` is the segment end extended into the
    # following silence; `drift` is how far the clip overruns that slot.
    slot_end: float | None = None
    tts_duration: float | None = None
    speed: float | None = None
    atempo: float | None = None
    drift: float | None = None
    # How far before the original speaker stopped this line's audio stops.
    # Zero is the goal; anything positive is a dub that ends while the lips are
    # still moving, which is the most obvious way a dub gives itself away.
    ends_early: float | None = None

    @property
    def duration(self) -> float:
        return max(0.0, self.end - self.start)


class Speaker(BaseModel):
    id: str
    label: str
    gender: Gender = "unknown"
    gender_confidence: float = 0.0
    median_f0: float | None = None
    talk_time: float = 0.0
    segment_count: int = 0
    color: str = SPEAKER_COLORS[0]

    voice_id: str | None = None
    voice_name: str | None = None

    # Longest clean slice of this speaker, for the "hear the original" button.
    sample_start: float | None = None
    sample_end: float | None = None

    overridden: bool = False


class Stage(BaseModel):
    name: str
    status: StageStatus = "pending"
    started_at: str | None = None
    ended_at: str | None = None
    duration: float | None = None
    message: str | None = None
    error: str | None = None
    # 0-1 while a long stage runs. Progress arrives over SSE too, but the UI
    # also polls, so it has to survive in the saved job.
    progress: float | None = None


class Usage(BaseModel):
    stt_seconds: float = 0.0
    tts_characters: int = 0
    translate_input_tokens: int = 0
    translate_output_tokens: int = 0

    stt_cost: float = 0.0
    tts_cost: float = 0.0
    translate_cost: float = 0.0

    @property
    def total_cost(self) -> float:
        return self.stt_cost + self.tts_cost + self.translate_cost


class Metrics(BaseModel):
    median_drift: float | None = None
    max_drift: float | None = None
    segments_over_speed: int = 0
    segments_total: int = 0
    max_ends_early: float | None = None
    segments_ending_early: int = 0
    wall_time: float | None = None


class Job(BaseModel):
    id: str
    created_at: str = Field(default_factory=_now)
    status: Literal["queued", "running", "awaiting_speakers", "done", "error"] = "queued"

    filename: str = ""
    target_language: Literal["hi", "en"] = "hi"
    speaker_hint: int | None = None
    # Gender detection is unreliable on synthetic and heavily processed voices,
    # so by default the pipeline stops and asks before spending anything on TTS.
    confirm_speakers: bool = True
    speakers_confirmed: bool = False
    # Voice IDs chosen on the upload screen, in speaker order: index 0 is
    # Speaker 1 (most talk time). Empty slots mean "auto-assign that speaker".
    preferred_voices: list[str] = Field(default_factory=list)

    duration: float | None = None
    source_language: str | None = None
    separation_method: str | None = None
    separation_degraded: bool = False

    stages: list[Stage] = Field(
        default_factory=lambda: [Stage(name=n) for n in STAGES]
    )
    segments: list[Segment] = Field(default_factory=list)
    speakers: list[Speaker] = Field(default_factory=list)
    usage: Usage = Field(default_factory=Usage)
    metrics: Metrics = Field(default_factory=Metrics)
    error: str | None = None

    def stage(self, name: str) -> Stage:
        for s in self.stages:
            if s.name == name:
                return s
        raise KeyError(name)

    def speaker(self, speaker_id: str) -> Speaker | None:
        return next((s for s in self.speakers if s.id == speaker_id), None)
