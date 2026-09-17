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
        return {"favorites": [], "recent": {}}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        return {"favorites": [], "recent": {}}

    data.setdefault("favorites", [])
    data.setdefault("recent", {})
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
