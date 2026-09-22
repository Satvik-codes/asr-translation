from __future__ import annotations

import asyncio
import json
import os
import time
import uuid
from pathlib import Path

from .config import DATA_DIR
from .models import Job


def new_job_id() -> str:
    return uuid.uuid4().hex[:12]


def job_dir(job_id: str) -> Path:
    d = DATA_DIR / job_id
    d.mkdir(parents=True, exist_ok=True)
    (d / "tts").mkdir(exist_ok=True)
    return d


def path_for(job_id: str, name: str) -> Path:
    return job_dir(job_id) / name


def tts_path(job_id: str, segment_id: int) -> Path:
    return job_dir(job_id) / "tts" / f"seg_{segment_id:04d}.wav"


def bed_path(job_id: str) -> Path:
    """Background bed: the original audio with the voices removed."""
    return path_for(job_id, "bed.wav")


def vocals_path(job_id: str) -> Path:
    """Isolated original speech. Used for gender detection, not for output."""
    return path_for(job_id, "vocals.wav")


def write_json_atomic(path: Path, payload: dict) -> None:
    """Write via a temp file + replace so a crash mid-write can't corrupt the job.

    The tmp name is unique per call so concurrent savers (pipeline thread +
    request thread, or two queued redubs) never share/clobber one file. The
    replace is retried because Windows briefly locks fresh files (Defender /
    indexer) and raises PermissionError (WinError 5) on os.replace.
    """
    tmp = path.with_name(f"{path.name}.{os.getpid()}.{uuid.uuid4().hex}.tmp")
    try:
        tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        for attempt in range(6):
            try:
                os.replace(tmp, path)
                return
            except PermissionError:
                if attempt == 5:
                    raise
                time.sleep(0.05 * (2**attempt))
    finally:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass


def save_job(job: Job) -> None:
    write_json_atomic(path_for(job.id, "job.json"), job.model_dump())


def load_job(job_id: str) -> Job | None:
    p = DATA_DIR / job_id / "job.json"
    if not p.exists():
        return None
    return Job.model_validate_json(p.read_text(encoding="utf-8"))


def list_jobs() -> list[dict]:
    if not DATA_DIR.exists():
        return []
    out = []
    for d in DATA_DIR.iterdir():
        job = load_job(d.name) if d.is_dir() else None
        if job:
            out.append(
                {
                    "id": job.id,
                    "filename": job.filename,
                    "status": job.status,
                    "created_at": job.created_at,
                    "target_language": job.target_language,
                }
            )
    # Newest first. Directory names are random hex, so sorting by those - which
    # is what this did - put jobs in an arbitrary order that merely looked sorted.
    out.sort(key=lambda j: j["created_at"], reverse=True)
    return out


class EventBus:
    """Fan-out of pipeline progress to any connected SSE clients.

    Subscribers that fall behind are dropped rather than allowed to block the
    pipeline - progress events are advisory, the job.json on disk is the truth.
    """

    def __init__(self) -> None:
        self._subs: dict[str, list[asyncio.Queue]] = {}

    def subscribe(self, job_id: str) -> asyncio.Queue:
        q: asyncio.Queue = asyncio.Queue(maxsize=200)
        self._subs.setdefault(job_id, []).append(q)
        return q

    def unsubscribe(self, job_id: str, q: asyncio.Queue) -> None:
        subs = self._subs.get(job_id)
        if subs and q in subs:
            subs.remove(q)
        if subs is not None and not subs:
            self._subs.pop(job_id, None)

    def publish(self, job_id: str, event: dict) -> None:
        for q in list(self._subs.get(job_id, [])):
            try:
                q.put_nowait(event)
            except asyncio.QueueFull:
                pass


bus = EventBus()
