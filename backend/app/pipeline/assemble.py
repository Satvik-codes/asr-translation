from __future__ import annotations

import statistics
import tempfile
from pathlib import Path

import numpy as np
import soundfile as sf

from ..config import get_settings
from ..models import Metrics, Segment
from ..store import bed_path, tts_path
from .media import SAMPLE_RATE, apply_atempo
from .timeline import Slot, compute_slots, plan_fit

# Just enough taper to stop a hard cut clicking. At 3 ms this is inaudible but
# still lets one speaker stop and the next start effectively on the same sample.
EDGE_FADE_MS = 3.0

# Silence below this is treated as leading/trailing padding from the TTS engine
# and removed, so speech begins on the segment's first sample rather than
# whenever the model decided to start talking.
SILENCE_FLOOR_DB = -45.0
SILENCE_WINDOW_MS = 10.0

OVER_SPEED_FLAG = 1.25

# Filling a short line: silence is added inside the line's own pauses rather
# than after its last word. A pause has to be at least this long to count as a
# real breath worth widening, and no single one is stretched past the cap or it
# reads as a dropout.
MIN_PAUSE_MS = 70.0
MAX_PAUSE_INSERT_MS = 1500.0


def _to_mono(data: np.ndarray) -> np.ndarray:
    return data.mean(axis=1) if data.ndim > 1 else data


def trim_silence(clip: np.ndarray, rate: int) -> np.ndarray:
    """Drop leading and trailing near-silence from a TTS render.

    ElevenLabs pads most renders with a little silence. Left in place that
    padding is what makes a dub sound "late" even when the segment start is
    correct, so it has to go before anything is aligned.
    """
    if clip.size == 0:
        return clip

    window = max(1, int(rate * SILENCE_WINDOW_MS / 1000))
    usable = (clip.size // window) * window
    if usable < window:
        return clip

    frames = clip[:usable].reshape(-1, window)
    rms = np.sqrt(np.mean(frames.astype(np.float64) ** 2, axis=1))
    peak = float(rms.max()) if rms.size else 0.0
    if peak <= 0:
        return clip

    threshold = peak * (10.0 ** (SILENCE_FLOOR_DB / 20.0))
    loud = np.flatnonzero(rms > threshold)
    if loud.size == 0:
        return clip

    start = int(loud[0]) * window
    end = min(clip.size, (int(loud[-1]) + 1) * window)
    return clip[start:end]


def _edge_fade(clip: np.ndarray, rate: int) -> np.ndarray:
    n = min(int(rate * EDGE_FADE_MS / 1000), clip.size // 2)
    if n <= 0:
        return clip
    ramp = np.linspace(0.0, 1.0, n, dtype=np.float32)
    clip = clip.copy()
    clip[:n] *= ramp
    clip[-n:] *= ramp[::-1]
    return clip


def _internal_pauses(clip: np.ndarray, rate: int) -> list[tuple[int, int]]:
    """Silent runs inside the clip - the breaths between phrases.

    Runs touching either edge are excluded: the clip has already been de-padded,
    so an edge run is not a pause the speaker took.
    """
    window = max(1, int(rate * SILENCE_WINDOW_MS / 1000))
    usable = (clip.size // window) * window
    if usable < window * 3:
        return []

    frames = clip[:usable].reshape(-1, window)
    rms = np.sqrt(np.mean(frames.astype(np.float64) ** 2, axis=1))
    peak = float(rms.max()) if rms.size else 0.0
    if peak <= 0:
        return []

    quiet = rms <= peak * (10.0 ** (SILENCE_FLOOR_DB / 20.0))
    minimum = max(1, int(MIN_PAUSE_MS / SILENCE_WINDOW_MS))

    runs: list[tuple[int, int]] = []
    start = None
    for index, is_quiet in enumerate(quiet):
        if is_quiet and start is None:
            start = index
        elif not is_quiet and start is not None:
            if index - start >= minimum and start > 0:
                runs.append((start * window, index * window))
            start = None
    # A trailing run is ignored on purpose - it is the end of the line.
    return runs


def _fill_pauses(clip: np.ndarray, rate: int, target_samples: int) -> np.ndarray:
    """Stretch a short line to its target by widening the pauses inside it.

    A dub that is simply padded at the end stops talking while the original
    speaker is still going, which is what this exists to prevent. Widening the
    speaker's own pauses instead keeps the line running to the end of its slot
    and sounds like someone taking their time rather than someone stopping.
    """
    deficit = target_samples - clip.size
    if deficit <= 0:
        return clip

    pauses = _internal_pauses(clip, rate)
    if not pauses:
        # No breath to widen. The caller has already slowed the voice as far as
        # it will go, so silence is all that is left - but it is the last
        # resort, not the first, and the shortfall is reported either way.
        return np.concatenate([clip, np.zeros(deficit, dtype=np.float32)])

    total = sum(end - start for start, end in pauses)
    cap = int(MAX_PAUSE_INSERT_MS / 1000 * rate)

    pieces: list[np.ndarray] = []
    cursor = 0
    remaining = deficit

    for start, end in pauses:
        # Longer pauses absorb proportionally more, so the rhythm is preserved.
        share = int(deficit * ((end - start) / total)) if total else 0
        share = max(0, min(share, cap, remaining))
        pieces.append(clip[cursor:end])
        if share:
            pieces.append(np.zeros(share, dtype=np.float32))
            remaining -= share
        cursor = end

    pieces.append(clip[cursor:])
    filled = np.concatenate(pieces)

    # Anything the caps refused still has to go somewhere.
    if remaining > 0:
        filled = np.concatenate([filled, np.zeros(remaining, dtype=np.float32)])
    return filled


def speech_end(clip: np.ndarray, rate: int) -> float:
    """Seconds from the clip's start to its last audible sample.

    Trailing silence does not count: the question this answers is when the
    dubbed voice actually stops talking, which is what a viewer compares
    against the speaker's lips.
    """
    if clip.size == 0:
        return 0.0
    window = max(1, int(rate * SILENCE_WINDOW_MS / 1000))
    usable = (clip.size // window) * window
    if usable < window:
        return clip.size / rate

    frames = clip[:usable].reshape(-1, window)
    rms = np.sqrt(np.mean(frames.astype(np.float64) ** 2, axis=1))
    peak = float(rms.max()) if rms.size else 0.0
    if peak <= 0:
        return 0.0

    loud = np.flatnonzero(rms > peak * (10.0 ** (SILENCE_FLOOR_DB / 20.0)))
    if loud.size == 0:
        return 0.0
    return min(clip.size, (int(loud[-1]) + 1) * window) / rate


def _exact_length(clip: np.ndarray, samples: int) -> np.ndarray:
    """Force a clip to an exact sample count - pad with silence or cut."""
    if samples <= 0:
        return np.zeros(0, dtype=np.float32)
    if clip.size == samples:
        return clip
    if clip.size > samples:
        return clip[:samples]
    return np.concatenate([clip, np.zeros(samples - clip.size, dtype=np.float32)])


def _fit_clip(
    src: Path, slot: Slot, tmpdir: Path, segment_id: int
) -> tuple[np.ndarray, float, float, float]:
    """Load, de-pad, tempo-fit and hard-bound one clip.

    Returns the samples to lay down, the tempo applied, the seconds of speech
    lost to the hard boundary, and how far short of the original speaker's end
    the audio stops.
    """
    settings = get_settings()
    clip = _to_mono(sf.read(str(src), dtype="float32", always_2d=False)[0])
    clip = trim_silence(clip, SAMPLE_RATE)

    plan = plan_fit(
        clip.size / SAMPLE_RATE,
        slot,
        settings.max_tempo_up,
        settings.min_tempo_down,
        settings.tail_pad,
    )

    if abs(plan.tempo - 1.0) > 0.005 and clip.size:
        staged = tmpdir / f"in_{segment_id:04d}.wav"
        stretched = tmpdir / f"out_{segment_id:04d}.wav"
        sf.write(str(staged), clip, SAMPLE_RATE, subtype="PCM_16")
        apply_atempo(staged, stretched, plan.tempo)
        clip = _to_mono(sf.read(str(stretched), dtype="float32", always_2d=False)[0])

    # atempo's output length is close to but not exactly target/tempo, so the
    # final length is forced here. This is what keeps placement sample-exact
    # rather than accumulating a few milliseconds of error per segment.
    target_samples = int(round(plan.target * SAMPLE_RATE))
    hard_samples = int(round(slot.hard * SAMPLE_RATE))
    bounded = min(target_samples, hard_samples)

    # Short line: widen its pauses so it runs to the end of the slot instead of
    # finishing early and leaving the original speaker talking over silence.
    if plan.fill > 0.01 and clip.size < bounded:
        clip = _fill_pauses(clip, SAMPLE_RATE, bounded)

    lost = plan.truncated + max(0.0, (clip.size - bounded) / SAMPLE_RATE) if clip.size > bounded else plan.truncated

    clip = _exact_length(clip, bounded)

    # Measured against where the speaker actually stopped, not against the
    # padded target - the tail allowance is headroom, not something to be short
    # of.
    early = max(0.0, slot.preferred - speech_end(clip, SAMPLE_RATE))

    return _edge_fade(clip, SAMPLE_RATE), plan.tempo, lost, early


def assemble(
    job_id: str,
    segments: list[Segment],
    total_duration: float,
    dest: Path,
    background: Path | None = None,
) -> Metrics:
    """Lay every dubbed clip onto the background bed at its exact start sample.

    The bed is the original audio with the voices removed, so music, applause and
    room tone survive while the original speech does not. Each clip is placed at
    `round(start * rate)` and cut at the next speaker's first sample, which is
    what makes interruptions land where they do in the original.
    """
    bed = background if background is not None else bed_path(job_id)
    total_samples = int(round(total_duration * SAMPLE_RATE)) + SAMPLE_RATE
    track = np.zeros(total_samples, dtype=np.float32)

    if bed is not None and bed.exists():
        data = _to_mono(sf.read(str(bed), dtype="float32", always_2d=False)[0])
        usable = min(track.size, data.size)
        track[:usable] += data[:usable]

    slots = compute_slots(segments, total_duration)
    losses: list[float] = []
    early_counts: list[float] = []
    over_speed = 0

    with tempfile.TemporaryDirectory() as raw_tmp:
        tmpdir = Path(raw_tmp)

        for segment, slot in zip(segments, slots):
            src = tts_path(job_id, segment.id)
            segment.slot_end = round(slot.preferred_end, 4)

            if not (segment.translated or "").strip() or not src.exists():
                segment.drift = 0.0
                segment.atempo = 1.0
                segment.ends_early = 0.0
                continue

            clip, tempo, lost, early = _fit_clip(src, slot, tmpdir, segment.id)

            segment.atempo = round(tempo, 4)
            segment.tts_duration = round(clip.size / SAMPLE_RATE, 4)
            segment.drift = round(lost, 4)
            segment.ends_early = round(early, 4)
            losses.append(lost)
            if early > 0.05:
                early_counts.append(early)
            if tempo > OVER_SPEED_FLAG:
                over_speed += 1

            offset = int(round(slot.start * SAMPLE_RATE))
            end = offset + clip.size
            if end > track.size:
                track = np.pad(track, (0, end - track.size))
            track[offset:end] += clip

    peak = float(np.max(np.abs(track))) if track.size else 0.0
    if peak > 0.99:
        track *= 0.99 / peak

    sf.write(str(dest), track, SAMPLE_RATE, subtype="PCM_16")

    return Metrics(
        median_drift=round(statistics.median(losses), 3) if losses else 0.0,
        max_drift=round(max(losses), 3) if losses else 0.0,
        segments_over_speed=over_speed,
        segments_total=len(segments),
        max_ends_early=round(max(early_counts), 3) if early_counts else 0.0,
        segments_ending_early=len(early_counts),
    )


def to_srt(segments: list[Segment], translated: bool) -> str:
    def stamp(value: float) -> str:
        ms = int(round(value * 1000))
        h, ms = divmod(ms, 3_600_000)
        m, ms = divmod(ms, 60_000)
        s, ms = divmod(ms, 1000)
        return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"

    lines = []
    index = 1
    for seg in segments:
        text = (seg.translated if translated else seg.text) or ""
        if not text.strip():
            continue
        lines.append(f"{index}\n{stamp(seg.start)} --> {stamp(seg.end)}\n{text.strip()}\n")
        index += 1
    return "\n".join(lines)
