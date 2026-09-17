"""Split the original audio into voices and everything else.

This replaces an earlier band-pass attempt that kept 300-3500 Hz - which is the
speech band, so it preserved exactly what it was meant to remove. Separating
voices from music is not something an EQ curve can do; it needs a model trained
on the task.

Two outputs, both needed:

* **bed** - music, effects and room tone with the voices gone. The dub is laid
  on top of this, which is how the original atmosphere survives while the
  original speech does not.
* **vocals** - isolated speech. Never reaches the output; it is what gender
  detection measures, and pitch on clean speech is far more reliable than pitch
  measured through a music bed.
"""
from __future__ import annotations

import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np
import soundfile as sf

from ..config import get_settings
from . import media
from .media import SAMPLE_RATE

GENDER_SAMPLE_RATE = 16000


class SeparationError(RuntimeError):
    pass


def available() -> bool:
    try:
        import demucs  # noqa: F401

        return True
    except ImportError:
        return False


def _device() -> str:
    configured = get_settings().separation_device
    if configured != "auto":
        return configured
    try:
        import torch

        # htdemucs needs roughly 3 GB to run comfortably; below that CPU is
        # slower but will not fall over mid-job.
        if torch.cuda.is_available():
            free, _ = torch.cuda.mem_get_info()
            if free > 3 * 1024**3:
                return "cuda"
    except Exception:
        pass
    return "cpu"


def _run_demucs(source: Path, outdir: Path) -> Path:
    settings = get_settings()
    args = [
        sys.executable, "-m", "demucs",
        "--two-stems", "vocals",
        "-n", settings.demucs_model,
        "--device", _device(),
        "-o", str(outdir),
        str(source),
    ]
    proc = subprocess.run(args, capture_output=True, text=True, encoding="utf-8", errors="replace")
    if proc.returncode != 0:
        tail = (proc.stderr or proc.stdout or "").strip().splitlines()[-6:]
        raise SeparationError("demucs failed: " + " | ".join(tail))

    produced = outdir / settings.demucs_model / source.stem
    if not (produced / "no_vocals.wav").exists():
        raise SeparationError(f"demucs produced no output in {produced}")
    return produced


def _silent_bed(reference: Path, dest: Path) -> None:
    """A full-length silent track, so assembly still has a canvas to mix onto."""
    import subprocess as sp

    probe = sp.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration",
         "-of", "default=nw=1:nk=1", str(reference)],
        capture_output=True, text=True,
    )
    try:
        seconds = float((probe.stdout or "0").strip())
    except ValueError:
        seconds = 0.0
    samples = int(seconds * SAMPLE_RATE)
    sf.write(str(dest), np.zeros(samples, dtype=np.float32), SAMPLE_RATE, subtype="PCM_16")


ISOLATION_URL = "https://api.elevenlabs.io/v1/audio-isolation"


def _isolate_via_api(source_media: Path, bed_out: Path, vocals_out: Path) -> None:
    """Use ElevenLabs voice isolation, then subtract to recover the bed.

    The API returns speech only, so the background has to be derived. A plain
    subtraction leaves audible speech behind whenever the model applied any gain
    of its own, so each short block is scaled by the least-squares factor that
    best cancels it - which removes far more of the voice than a fixed 1:1
    subtraction does.
    """
    import httpx

    settings = get_settings()
    with tempfile.TemporaryDirectory() as raw_tmp:
        tmpdir = Path(raw_tmp)
        mono = tmpdir / "mono.wav"
        media.resample(source_media, mono, GENDER_SAMPLE_RATE, channels=1)

        with mono.open("rb") as fh:
            with httpx.Client(timeout=settings.request_timeout) as client:
                resp = client.post(
                    ISOLATION_URL,
                    headers={"xi-api-key": settings.elevenlabs_api_key},
                    files={"audio": (mono.name, fh, "audio/wav")},
                    data={"file_format": "pcm_s16le_16"},
                )
        if resp.status_code >= 400:
            raise SeparationError(f"isolation returned {resp.status_code}: {resp.text[:300]}")

        speech = np.frombuffer(resp.content, dtype="<i2").astype(np.float32) / 32768.0
        original, _ = sf.read(str(mono), dtype="float32", always_2d=False)

        length = min(speech.size, original.size)
        speech, original = speech[:length], original[:length]

        block = GENDER_SAMPLE_RATE // 10  # 100 ms
        bed = np.empty(length, dtype=np.float32)
        for start in range(0, length, block):
            o = original[start : start + block]
            v = speech[start : start + block]
            energy = float(np.dot(v, v))
            gain = float(np.dot(o, v)) / energy if energy > 1e-9 else 0.0
            bed[start : start + block] = o - np.clip(gain, 0.0, 4.0) * v

        raw_vocals = tmpdir / "vocals_raw.wav"
        raw_bed = tmpdir / "bed_raw.wav"
        sf.write(str(raw_vocals), speech, GENDER_SAMPLE_RATE, subtype="PCM_16")
        sf.write(str(raw_bed), bed, GENDER_SAMPLE_RATE, subtype="PCM_16")

        media.resample(raw_bed, bed_out, SAMPLE_RATE, channels=1)
        media.resample(raw_vocals, vocals_out, GENDER_SAMPLE_RATE, channels=1)


def _pick_backend() -> str:
    configured = get_settings().separation_backend
    if configured != "auto":
        return configured

    # Demucs is the better separator but it is unusably slow on CPU - roughly
    # 14x realtime, so an hour for a five minute clip. Only reach for it when
    # there is a GPU to run it on.
    if available() and _device() == "cuda":
        return "demucs"
    if get_settings().elevenlabs_api_key:
        return "elevenlabs"
    return "demucs" if available() else "none"


def separate(source_media: Path, bed_out: Path, vocals_out: Path) -> dict:
    """Produce the background bed and the isolated vocals.

    Falls back to a silent bed when nothing is available. That is deliberate:
    a dub over silence is merely dry, while a dub over a failed separation has
    the original speakers talking underneath it.
    """
    backend = _pick_backend()

    if backend == "elevenlabs":
        _isolate_via_api(source_media, bed_out, vocals_out)
        return {
            "method": "elevenlabs",
            "detail": "voice isolation, background recovered by subtraction",
            "degraded": False,
        }

    if backend == "none" or not available():
        # No bed, and gender detection measures the raw mix. The classifier
        # copes with background noise; it is pitch tracking that does not.
        _silent_bed(source_media, bed_out)
        media.resample(source_media, vocals_out, GENDER_SAMPLE_RATE, channels=1)
        return {
            "method": "none",
            "detail": "original audio muted, no background kept",
            "degraded": False,
        }

    with tempfile.TemporaryDirectory() as raw_tmp:
        tmpdir = Path(raw_tmp)

        # Demucs wants full-band stereo, not the 16 kHz mono ASR track.
        hq = tmpdir / "mix.wav"
        media.extract_audio_hq(source_media, hq)

        produced = _run_demucs(hq, tmpdir / "stems")

        # The bed joins the dub at the pipeline's working rate; the vocals go to
        # the gender model at the rate wav2vec2 expects.
        media.resample(produced / "no_vocals.wav", bed_out, SAMPLE_RATE, channels=1)
        media.resample(produced / "vocals.wav", vocals_out, GENDER_SAMPLE_RATE, channels=1)

    return {
        "method": get_settings().demucs_model,
        "detail": f"separated on {_device()}",
        "degraded": False,
    }
