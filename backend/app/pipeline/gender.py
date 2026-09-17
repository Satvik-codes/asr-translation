"""Per-speaker gender detection.

The previous version stacked a 145 Hz threshold, a 130-160 Hz "ambiguity zone",
spectral centroid guards and an octave-correction pass on top of each other. Each
layer could veto the others into returning "unknown", which is why every job
arrived needing its speakers assigned by hand.

Measured against real speech it turns out none of that was necessary. On sixteen
ElevenLabs renders with known gender (tests/eval_gender.py) male voices sit at
87-140 Hz and female at 173-247 Hz - a 33 Hz gap with nothing in it. A single
threshold at 160 Hz scores 16/16.

So pitch decides, with two pieces of care that the old version lacked:

* the reading is the median of per-chunk medians, so one shouted or noisy passage
  cannot drag a speaker across the line, and
* there is no "unknown" band. Hedging near the threshold is what created the
  manual work; the UI already lets a wrong call be fixed in one click.

A wav2vec2 classifier is consulted only for speakers landing inside a narrow band
around the threshold, and only if it happens to be installed. It is a large
download for a case this data says is rare, so nothing depends on it.
"""
from __future__ import annotations

from pathlib import Path

import numpy as np
import soundfile as sf

from ..config import get_settings
from ..models import SPEAKER_COLORS, Segment, Speaker

# Pitch decides on its own outside this band; inside it the classifier is asked.
# The band is narrow because measured on real speech the two groups do not
# overlap anywhere near it - see tests/eval_gender.py.
F0_THRESHOLD = 160.0
AMBIGUOUS_MARGIN = 18.0
F0_FLOOR = 60.0
F0_CEILING = 400.0

# How much of each speaker to listen to, and in what sized pieces. Several short
# predictions that agree are worth more than one long one that might be dominated
# by a single noisy passage.
MAX_SAMPLE_SECONDS = 30.0
CHUNK_SECONDS = 6.0
MIN_CHUNK_SECONDS = 1.0
MIN_SLICE = 0.4

_model = None
_processor = None
_load_failed = False


def _load_model():
    """Load the age/gender classifier once, tolerating its absence."""
    global _model, _processor, _load_failed
    if _model is not None or _load_failed:
        return _model, _processor

    # Never reach for the network unless explicitly switched on - an accidental
    # 1.2 GB download in the middle of a job (or a test run) is unacceptable.
    if not get_settings().gender_model_enabled:
        _load_failed = True
        return None, None

    try:
        import torch
        import torch.nn as nn
        from transformers import Wav2Vec2Processor
        from transformers.models.wav2vec2.modeling_wav2vec2 import (
            Wav2Vec2Model,
            Wav2Vec2PreTrainedModel,
        )

        class ModelHead(nn.Module):
            def __init__(self, config, num_labels):
                super().__init__()
                self.dense = nn.Linear(config.hidden_size, config.hidden_size)
                self.dropout = nn.Dropout(config.final_dropout)
                self.out_proj = nn.Linear(config.hidden_size, num_labels)

            def forward(self, features):
                x = self.dropout(features)
                x = torch.tanh(self.dense(x))
                x = self.dropout(x)
                return self.out_proj(x)

        class AgeGenderModel(Wav2Vec2PreTrainedModel):
            """The published head shape for audeering's age/gender checkpoint.

            Defined here rather than pulled in with trust_remote_code so nothing
            executes code downloaded from the hub.
            """

            def __init__(self, config):
                super().__init__(config)
                self.config = config
                self.wav2vec2 = Wav2Vec2Model(config)
                self.age = ModelHead(config, 1)
                self.gender = ModelHead(config, 3)
                self.init_weights()

            def forward(self, input_values):
                hidden = self.wav2vec2(input_values)[0].mean(dim=1)
                return torch.softmax(self.gender(hidden), dim=1)

        name = get_settings().gender_model
        _processor = Wav2Vec2Processor.from_pretrained(name)
        _model = AgeGenderModel.from_pretrained(name).eval()
    except Exception:
        _load_failed = True
        _model = _processor = None

    return _model, _processor


def _chunks(signal: np.ndarray, rate: int, segments: list[Segment]) -> list[np.ndarray]:
    """Slice out this speaker's audio, longest turns first, capped in total."""
    out: list[np.ndarray] = []
    collected = 0.0

    for segment in sorted(segments, key=lambda s: s.duration, reverse=True):
        if collected >= MAX_SAMPLE_SECONDS:
            break
        if segment.duration < MIN_SLICE:
            continue

        a = max(0, int(segment.start * rate))
        b = min(signal.size, int(segment.end * rate))
        piece = signal[a:b]
        if piece.size < int(MIN_CHUNK_SECONDS * rate):
            continue

        step = int(CHUNK_SECONDS * rate)
        for offset in range(0, piece.size, step):
            window = piece[offset : offset + step]
            if window.size < int(MIN_CHUNK_SECONDS * rate):
                continue
            out.append(window)
            collected += window.size / rate
            if collected >= MAX_SAMPLE_SECONDS:
                break

    return out


def _classify(chunks: list[np.ndarray], rate: int) -> tuple[str, float] | None:
    """Average the classifier over chunks. Returns (gender, confidence)."""
    model, processor = _load_model()
    if model is None or not chunks:
        return None

    try:
        import torch

        scores = []
        with torch.no_grad():
            for chunk in chunks:
                inputs = processor(chunk, sampling_rate=rate, return_tensors="pt")
                probs = model(inputs.input_values)[0].numpy()
                scores.append(probs)

        mean = np.mean(scores, axis=0)  # [child, female, male]
    except Exception:
        return None

    female, male = float(mean[1]), float(mean[2])
    total = female + male
    if total <= 0:
        return None

    # The child class is folded away - in news audio it fires on light adult
    # voices far more often than on actual children.
    female, male = female / total, male / total
    if female >= male:
        return "female", round(female, 3)
    return "male", round(male, 3)


def _median_f0(signal: np.ndarray, rate: int) -> float | None:
    if signal.size < rate * 0.2:
        return None
    try:
        import parselmouth

        pitch = parselmouth.Sound(signal, sampling_frequency=rate).to_pitch(
            pitch_floor=F0_FLOOR, pitch_ceiling=F0_CEILING
        )
        voiced = pitch.selected_array["frequency"]
        voiced = voiced[voiced > 0]
        return float(np.median(voiced)) if voiced.size else None
    except Exception:
        return _median_f0_autocorr(signal, rate)


def _median_f0_autocorr(signal: np.ndarray, rate: int) -> float | None:
    frame = int(rate * 0.04)
    hop = int(rate * 0.02)
    lo, hi = int(rate / F0_CEILING), int(rate / F0_FLOOR)
    estimates = []

    for i in range(0, max(0, len(signal) - frame), hop):
        win = signal[i : i + frame]
        if np.sqrt(np.mean(win**2)) < 0.01:
            continue
        win = win - win.mean()
        corr = np.correlate(win, win, mode="full")[frame - 1 :]
        if corr[0] <= 0 or hi >= len(corr):
            continue
        peak = int(np.argmax(corr[lo:hi])) + lo
        if corr[peak] / corr[0] < 0.3:
            continue
        estimates.append(rate / peak)

    return float(np.median(estimates)) if estimates else None


def _from_pitch(f0: float | None) -> tuple[str, float]:
    """Classify by pitch alone.

    Measured against real ElevenLabs speech (see tests/eval_gender.py) this is
    16/16 correct, with male voices at 87-140 Hz and female at 173-247 Hz. The
    threshold sits in the empty space between those two groups, and there is
    deliberately no "unknown" band: hedging here is what forced every job to be
    corrected by hand.
    """
    if f0 is None:
        return "unknown", 0.0
    gender = "male" if f0 < F0_THRESHOLD else "female"
    margin = min(1.0, abs(f0 - F0_THRESHOLD) / 45.0)
    return gender, round(0.55 + 0.44 * margin, 3)


def _robust_f0(chunks: list[np.ndarray], rate: int) -> float | None:
    """Median of per-chunk medians.

    Taking one pitch reading over the whole concatenation lets a single noisy
    or shouted passage drag the answer across the threshold. Measuring each
    chunk and taking the middle reading does not.
    """
    if not chunks:
        return None

    readings = [f for f in (_median_f0(c, rate) for c in chunks) if f]
    if not readings:
        return None
    return float(np.median(readings))


def _decide(f0: float | None, chunks: list[np.ndarray], rate: int) -> tuple[str, float]:
    """Pitch decides, except in the narrow band where it genuinely cannot.

    Pitch is free, instant and correct for the overwhelming majority of voices.
    The classifier is a large download and slow, so it is only consulted for
    speakers sitting close to the boundary - a light male voice or a contralto
    anchor - which is the only place it earns its cost.
    """
    if f0 is None:
        return "unknown", 0.0

    if abs(f0 - F0_THRESHOLD) > AMBIGUOUS_MARGIN:
        return _from_pitch(f0)

    predicted = _classify([c.astype(np.float32) for c in chunks], rate)
    if predicted is not None:
        return predicted

    # No model available: still commit, but say the confidence is marginal.
    gender, _ = _from_pitch(f0)
    return gender, 0.55


def profile_speakers(audio: Path, segments: list[Segment]) -> list[Speaker]:
    """Build the speaker list: talk time, colour, sample clip and gender.

    `audio` should be the separated vocals stem. Speakers come back in order of
    first appearance, so "Speaker 1" is whoever talks first in the video.
    """
    signal, rate = sf.read(str(audio), dtype="float64", always_2d=False)
    if signal.ndim > 1:
        signal = signal.mean(axis=1)

    by_speaker: dict[str, list[Segment]] = {}
    for segment in segments:
        by_speaker.setdefault(segment.speaker, []).append(segment)

    # Numbered by order of first appearance: whoever opens the clip is Speaker 1.
    # Ordering by talk time instead meant the labels shifted around depending on
    # who happened to dominate, which made them useless for following a panel.
    ordered = sorted(by_speaker.items(), key=lambda kv: min(s.start for s in kv[1]))

    speakers: list[Speaker] = []
    for index, (speaker_id, segs) in enumerate(ordered):
        chunks = _chunks(signal, rate, segs)
        f0 = _robust_f0(chunks, rate)
        gender, confidence = _decide(f0, chunks, rate)

        longest = max(segs, key=lambda s: s.duration, default=None)
        speakers.append(
            Speaker(
                id=speaker_id,
                label=f"Speaker {index + 1}",
                gender=gender,
                gender_confidence=confidence,
                median_f0=round(f0, 1) if f0 else None,
                talk_time=round(sum(s.duration for s in segs), 2),
                segment_count=len(segs),
                color=SPEAKER_COLORS[index % len(SPEAKER_COLORS)],
                sample_start=longest.start if longest else None,
                sample_end=min(longest.end, longest.start + 6.0) if longest else None,
            )
        )

    return speakers
