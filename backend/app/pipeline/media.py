from __future__ import annotations

import json
import subprocess
from pathlib import Path

# Everything downstream of TTS runs at this rate; ElevenLabs is asked for
# pcm_24000 so no decode step is needed before assembly.
SAMPLE_RATE = 24000


class MediaError(RuntimeError):
    pass


def _run(args: list[str]) -> subprocess.CompletedProcess:
    proc = subprocess.run(args, capture_output=True, text=True, encoding="utf-8", errors="replace")
    if proc.returncode != 0:
        tail = (proc.stderr or "").strip().splitlines()[-6:]
        raise MediaError(f"{args[0]} failed: " + " | ".join(tail))
    return proc


def probe(path: Path) -> dict:
    proc = _run(
        [
            "ffprobe", "-v", "error",
            "-print_format", "json",
            "-show_format", "-show_streams",
            str(path),
        ]
    )
    return json.loads(proc.stdout)


def probe_summary(info: dict) -> dict:
    streams = info.get("streams", [])
    video = next((s for s in streams if s.get("codec_type") == "video"), None)
    audio = next((s for s in streams if s.get("codec_type") == "audio"), None)
    duration = float(info.get("format", {}).get("duration") or 0.0)
    return {
        "duration": duration,
        "has_audio": audio is not None,
        "width": video.get("width") if video else None,
        "height": video.get("height") if video else None,
        "video_codec": video.get("codec_name") if video else None,
        "audio_codec": audio.get("codec_name") if audio else None,
    }


def extract_audio(src: Path, dst: Path) -> None:
    """16 kHz mono PCM - what Scribe wants, and what parselmouth reads for F0."""
    _run([
        "ffmpeg", "-y", "-v", "error",
        "-i", str(src),
        "-vn", "-ac", "1", "-ar", "16000",
        "-c:a", "pcm_s16le",
        str(dst),
    ])


def extract_audio_hq(src: Path, dst: Path) -> None:
    """Full-band stereo for source separation.

    Demucs is trained on 44.1 kHz stereo; feeding it the 16 kHz mono ASR track
    throws away the stereo cues and high end it relies on to tell voices from
    music.
    """
    _run([
        "ffmpeg", "-y", "-v", "error",
        "-i", str(src),
        "-vn", "-ac", "2", "-ar", "44100",
        "-c:a", "pcm_s16le",
        str(dst),
    ])


def resample(src: Path, dst: Path, rate: int, channels: int = 1) -> None:
    _run([
        "ffmpeg", "-y", "-v", "error",
        "-i", str(src),
        "-ac", str(channels), "-ar", str(rate),
        "-c:a", "pcm_s16le",
        str(dst),
    ])


def slice_audio(src: Path, dst: Path, start: float, end: float) -> None:
    _run([
        "ffmpeg", "-y", "-v", "error",
        "-ss", f"{start:.3f}", "-to", f"{end:.3f}",
        "-i", str(src),
        "-c", "copy" if dst.suffix == src.suffix else "pcm_s16le",
        str(dst),
    ])


def atempo_filter(factor: float) -> str:
    """ffmpeg's atempo accepts 0.5-2.0 per instance, so chain for anything outside."""
    parts = []
    remaining = factor
    while remaining > 2.0:
        parts.append("atempo=2.0")
        remaining /= 2.0
    while remaining < 0.5:
        parts.append("atempo=0.5")
        remaining /= 0.5
    parts.append(f"atempo={remaining:.6f}")
    return ",".join(parts)


def apply_atempo(src: Path, dst: Path, factor: float) -> None:
    _run([
        "ffmpeg", "-y", "-v", "error",
        "-i", str(src),
        "-filter:a", atempo_filter(factor),
        "-ar", str(SAMPLE_RATE), "-ac", "1",
        str(dst),
    ])


def mux(video: Path, dub: Path, out: Path) -> None:
    """Attach the dub as the only audio track.

    The original audio is never mixed in here. Its music and effects already
    reach the output through the separated bed that assembly builds on, so
    mixing the source again would bring the original voices back with it.
    """
    _run([
        "ffmpeg", "-y", "-v", "error",
        "-i", str(video), "-i", str(dub),
        "-map", "0:v:0", "-map", "1:a:0",
        "-c:v", "copy", "-c:a", "aac", "-b:a", "192k",
        "-shortest", str(out),
    ])
