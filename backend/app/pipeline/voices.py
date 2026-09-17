from __future__ import annotations

import httpx

from ..config import get_settings
from ..models import Speaker

VOICES_URL = "https://api.elevenlabs.io/v1/voices"

# Used only if the account's voice list can't be fetched. These are long-standing
# ElevenLabs premade voices; all work with the multilingual models.
FALLBACK_VOICES = [
    {"voice_id": "pNInz6obpgDQGcFmaJgB", "name": "Adam", "gender": "male", "accent": "american"},
    {"voice_id": "onwK4e9ZLuTAKqWW03F9", "name": "Daniel", "gender": "male", "accent": "british"},
    {"voice_id": "TX3LPaxmHKxFdv7VOQHJ", "name": "Liam", "gender": "male", "accent": "american"},
    {"voice_id": "JBFqnCBsd6RMkjVDRZzb", "name": "George", "gender": "male", "accent": "british"},
    {"voice_id": "N2lVS1w4EtoT3dr4eOWO", "name": "Callum", "gender": "male", "accent": "transatlantic"},
    {"voice_id": "21m00Tcm4TlvDq8ikWAM", "name": "Rachel", "gender": "female", "accent": "american"},
    {"voice_id": "XB0fDUnXU5powFXDhCwa", "name": "Charlotte", "gender": "female", "accent": "swedish"},
    {"voice_id": "Xb7hH8MSUJpSbSDYk0k2", "name": "Alice", "gender": "female", "accent": "british"},
    {"voice_id": "pFZP5JQG7iQjIQuC4Bku", "name": "Lily", "gender": "female", "accent": "british"},
    {"voice_id": "XrExE9yKIg1WjnnlVkGX", "name": "Matilda", "gender": "female", "accent": "american"},
]

_cache: list[dict] | None = None


def fetch_voices(force: bool = False) -> list[dict]:
    """The account's own voice list, so assignment adapts to whatever is available."""
    global _cache
    if _cache is not None and not force:
        return _cache

    settings = get_settings()
    if not settings.elevenlabs_api_key:
        _cache = list(FALLBACK_VOICES)
        return _cache

    try:
        with httpx.Client(timeout=30.0) as client:
            resp = client.get(
                VOICES_URL, headers={"xi-api-key": settings.elevenlabs_api_key}
            )
        resp.raise_for_status()
        voices = []
        for v in resp.json().get("voices", []):
            labels = v.get("labels") or {}
            voices.append(
                {
                    "voice_id": v.get("voice_id"),
                    "name": v.get("name"),
                    "gender": (labels.get("gender") or "").lower() or "unknown",
                    "accent": (labels.get("accent") or "").lower(),
                    "age": (labels.get("age") or "").lower(),
                    "use_case": (labels.get("use_case") or "").lower(),
                    "description": (labels.get("description") or "").lower(),
                    "category": v.get("category") or "premade",
                    "preview_url": v.get("preview_url"),
                }
            )
        _cache = voices or list(FALLBACK_VOICES)
    except Exception:
        _cache = list(FALLBACK_VOICES)

    return _cache


def _pool(gender: str, target_language: str) -> list[dict]:
    """Voices for a gender, Indian-accented first when dubbing into Hindi."""
    voices = fetch_voices()
    matching = [v for v in voices if v["gender"] == gender]
    if not matching:
        matching = [v for v in voices if v["gender"] == "unknown"] or voices

    if target_language == "hi":
        indian = [v for v in matching if "indian" in v.get("accent", "")]
        return indian + [v for v in matching if v not in indian]
    return matching


def assign_voices(speakers: list[Speaker], target_language: str) -> None:
    """Give every speaker a gender-matched voice, and never repeat one.

    Two male speakers must still sound different or the dub is unfollowable, so
    already-taken voices are skipped even within the same gender pool.
    """
    taken: set[str] = {s.voice_id for s in speakers if s.overridden and s.voice_id}

    for speaker in speakers:
        if speaker.overridden and speaker.voice_id:
            continue

        gender = speaker.gender if speaker.gender != "unknown" else "male"
        candidates = _pool(gender, target_language)
        choice = next((v for v in candidates if v["voice_id"] not in taken), None)

        # Every voice of that gender is used; fall back to any unused voice.
        if choice is None:
            choice = next(
                (v for v in fetch_voices() if v["voice_id"] not in taken),
                candidates[0] if candidates else FALLBACK_VOICES[0],
            )

        speaker.voice_id = choice["voice_id"]
        speaker.voice_name = choice["name"]
        taken.add(choice["voice_id"])


def apply_preferred_voices(speakers: list[Speaker], preferred_voices: list[str]) -> int:
    """Pin user-chosen voices from the upload screen onto speakers in order.

    `preferred_voices[0]` goes to speakers[0] (Speaker 1 = most talk time).
    Empty/unknown/already-taken entries are skipped so auto-assignment fills
    those slots. Pinned speakers are marked overridden, so later re-runs and
    manual gender corrections never move them. Returns the pinned count.
    """
    catalog = {v["voice_id"]: v for v in fetch_voices()}
    taken: set[str] = {s.voice_id for s in speakers if s.voice_id}
    pinned = 0

    for speaker, voice_id in zip(speakers, preferred_voices):
        voice_id = (voice_id or "").strip()
        if not voice_id:
            continue
        chosen = catalog.get(voice_id)
        if chosen is None or chosen["voice_id"] in taken:
            continue
        speaker.voice_id = chosen["voice_id"]
        speaker.voice_name = chosen["name"]
        speaker.overridden = True
        taken.add(chosen["voice_id"])
        pinned += 1

    return pinned


def catalog_for_ui() -> list[dict]:
    """The voice list the browser renders, merged with the user's own history."""
    from .. import preferences

    prefs = preferences.load()
    favorites = set(prefs.get("favorites", []))
    recent = prefs.get("recent", {})

    catalog = []
    for v in fetch_voices():
        history = recent.get(v["voice_id"]) or {}
        catalog.append(
            {
                "voice_id": v["voice_id"],
                "name": v["name"],
                "gender": v.get("gender", "unknown"),
                "accent": v.get("accent", ""),
                "age": v.get("age", ""),
                "use_case": v.get("use_case", ""),
                "description": v.get("description", ""),
                "category": v.get("category", "premade"),
                "preview_url": v.get("preview_url"),
                "favorite": v["voice_id"] in favorites,
                "last_used": history.get("at"),
                "use_count": int(history.get("count", 0)),
            }
        )
    return catalog
