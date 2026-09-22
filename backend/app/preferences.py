"""Voice preferences that outlive a single job.

Favourites and usage history belong to the person, not the video, so they live
in one file beside the jobs rather than inside any of them.
"""
from __future__ import annotations

import json
from datetime import datetime, timezone

from .config import DATA_DIR
from .store import write_json_atomic

MAX_RECENT = 24


def _path():
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    return DATA_DIR.parent / "preferences.json"


def load() -> dict:
    path = _path()
    if not path.exists():
        return {"favorites": [], "recent": {}, "rates": {}}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        return {"favorites": [], "recent": {}, "rates": {}}

    data.setdefault("favorites", [])
    data.setdefault("recent", {})
    data.setdefault("rates", {})
    return data


def save(data: dict) -> None:
    write_json_atomic(_path(), data)


def set_favorite(voice_id: str, favorite: bool) -> dict:
    data = load()
    favorites = [v for v in data["favorites"] if v != voice_id]
    if favorite:
        favorites.insert(0, voice_id)
    data["favorites"] = favorites
    save(data)
    return data


def speaking_rate(voice_id: str, language: str) -> float | None:
    """Characters per second this voice actually produced, if we have measured it.

    The pipeline used to budget translations against a hardcoded guess. If a
    voice runs faster than the guess, every line comes back short - so the guess
    is only a seed now, replaced by measurement as soon as there is any.
    """
    entry = load()["rates"].get(f"{voice_id}:{language}")
    return float(entry["chars_per_second"]) if entry else None


def record_speaking_rate(voice_id: str, language: str, characters: int, seconds: float) -> None:
    """Fold one render into the running average for this voice and language."""
    if seconds <= 0 or characters <= 0:
        return

    data = load()
    key = f"{voice_id}:{language}"
    entry = data["rates"].get(key)
    observed = characters / seconds

    if entry:
        # A rolling average over renders, so one unusual line cannot move the
        # budget much but a genuine shift is picked up within a job or two.
        count = int(entry.get("samples", 1)) + 1
        previous = float(entry["chars_per_second"])
        data["rates"][key] = {
            "chars_per_second": round(previous + (observed - previous) / min(count, 20), 3),
            "samples": count,
        }
    else:
        data["rates"][key] = {"chars_per_second": round(observed, 3), "samples": 1}

    save(data)


def record_usage(voice_ids: list[str]) -> None:
    """Note that these voices were just used, for the 'recently used' sort."""
    if not voice_ids:
        return
    data = load()
    now = datetime.now(timezone.utc).isoformat()

    for voice_id in voice_ids:
        if not voice_id:
            continue
        entry = data["recent"].get(voice_id) or {"count": 0}
        entry["count"] = int(entry.get("count", 0)) + 1
        entry["at"] = now
        data["recent"][voice_id] = entry

    # Keep the file from growing without bound; oldest entries fall off.
    if len(data["recent"]) > MAX_RECENT:
        ordered = sorted(
            data["recent"].items(), key=lambda kv: kv[1].get("at", ""), reverse=True
        )
        data["recent"] = dict(ordered[:MAX_RECENT])

    save(data)
