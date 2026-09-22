import os
from functools import lru_cache
from pathlib import Path

from pydantic_settings import BaseSettings, SettingsConfigDict

BACKEND_DIR = Path(__file__).resolve().parent.parent
PROJECT_ROOT = BACKEND_DIR.parent
# On Render (or any container) this points at a mounted disk; the repo-relative
# default is only for local development. Everything a job produces lives here,
# so without a persistent disk the outputs vanish on every deploy.
DATA_ROOT = Path(os.environ.get("DATA_DIR", PROJECT_ROOT / "data"))
DATA_DIR = DATA_ROOT / "jobs"


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=BACKEND_DIR / ".env", env_file_encoding="utf-8", extra="ignore"
    )

    elevenlabs_api_key: str = ""
    openai_api_key: str = ""
    openai_model: str = "gpt-5.6-terra"

    tts_model_final: str = "eleven_multilingual_v2"
    tts_model_preview: str = "eleven_flash_v2_5"
    stt_model: str = "scribe_v2"

    # Time-fitting tolerances. See plan stage 8.
    # A dubbed line is fitted to the original speaker's window. These bound
    # how far the rate may move before it stops sounding like speech.
    max_tempo_up: float = 1.60
    min_tempo_down: float = 0.70

    # A dub finishing before the speaker's lips stop is the most obvious tell
    # that it is machine-made. Lines therefore aim to land just past the
    # original's end rather than exactly on it, and the leftover is absorbed by
    # slowing the voice rather than by trailing silence.
    tail_pad: float = 0.15
    # Past this much shortfall a line is re-translated once for a fuller
    # rendering, because no amount of slowing can honestly fill it. Kept well
    # below the tail allowance: with only 150ms of slack there is little room to
    # absorb a shortfall, so it is better to fix the words than to discover the
    # gap at assembly.
    ends_early_retry: float = 0.25

    # Applied at synthesis so the voice itself speaks faster, which sounds
    # better than stretching the rendered audio. atempo covers the remainder.
    tts_speed_max: float = 1.15
    # ElevenLabs' documented floor. This was 0.90 and, worse, unused: synthesis
    # only ever branched on speeding up, so a short line was padded with silence
    # instead of simply being spoken more slowly.
    tts_speed_min: float = 0.70

    # Demucs model + device for vocal separation. "auto" picks CUDA when free.
    demucs_model: str = "htdemucs"
    separation_device: str = "auto"
    # auto | demucs | elevenlabs | none. "auto" prefers demucs on a GPU and
    # falls back to the ElevenLabs isolator, because demucs on CPU is ~14x
    # realtime and would take over an hour for a five minute clip.
    separation_backend: str = "none"
    # Off by default. Pitch alone scores 16/16 on the real-speech fixtures, and
    # this checkpoint is a 1.2 GB download for the narrow band around the
    # threshold - not worth pulling unless someone asks for it.
    gender_model_enabled: bool = False
    gender_model: str = "audeering/wav2vec2-large-robust-24-ft-age-gender"

    request_timeout: float = 600.0

    # One TTS call is a few seconds. A 600s ceiling meant a single stalled
    # request froze a re-dub for ten minutes with nothing on screen, so voice
    # rendering gets its own short timeout and retries instead.
    tts_timeout: float = 90.0
    tts_retries: int = 2
    # Segments are independent, so they render in parallel. Keep this at or
    # under the concurrent-request limit of your ElevenLabs plan.
    tts_concurrency: int = 4


@lru_cache
def get_settings() -> Settings:
    return Settings()


# --- Pricing, Sept 2026. Used for the metrics panel. ---
SCRIBE_USD_PER_HOUR = 0.22

TTS_USD_PER_1K_CHARS = {
    "eleven_multilingual_v2": 0.10,
    "eleven_v3": 0.10,
    "eleven_flash_v2_5": 0.05,
    "eleven_turbo_v2_5": 0.05,
}

# USD per 1M tokens: (input, output)
OPENAI_USD_PER_1M = {
    "gpt-6-astra": (10.00, 50.00),
    "gpt-5.6-sol": (4.00, 20.00),
    "gpt-5.6-terra": (2.00, 12.00),
    "gpt-5.6-luna": (0.20, 1.20),
    "gpt-5-mini": (0.25, 2.00),
    "gpt-5-nano": (0.05, 0.40),
}
