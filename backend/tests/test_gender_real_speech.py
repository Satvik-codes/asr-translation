"""Gender detection measured on real speech rather than synthetic tones.

Fixtures are ElevenLabs renders of voices whose gender the platform labels, so
each file arrives with ground truth. Regenerate them with:

    python -m tests.make_gender_fixtures

Skipped when the fixtures are absent, so the suite still runs without API keys.
"""
from __future__ import annotations

import json
from pathlib import Path

import pytest
import soundfile as sf

from app.models import Segment
from app.pipeline import gender

FIXTURES = Path(__file__).resolve().parent / "fixtures"
MANIFEST = FIXTURES / "manifest.json"

pytestmark = pytest.mark.skipif(
    not MANIFEST.exists(), reason="run tests/make_gender_fixtures.py first"
)


def _entries():
    return json.loads(MANIFEST.read_text(encoding="utf-8"))


def _profile(path: Path):
    info = sf.info(str(path))
    duration = info.frames / info.samplerate
    segments = [Segment(id=0, start=0.0, end=duration, speaker="s0", text="x")]
    return gender.profile_speakers(path, segments)[0]


@pytest.mark.parametrize("entry", _entries() if MANIFEST.exists() else [], ids=lambda e: e["file"])
def test_every_fixture_is_classified_correctly(entry, monkeypatch):
    # Force the no-model path: the pitch route must stand on its own, because
    # the classifier is an optional extra that most installs will not have.
    monkeypatch.setattr(gender, "_classify", lambda chunks, rate: None)

    speaker = _profile(FIXTURES / entry["file"])

    assert speaker.gender == entry["gender"], (
        f"{entry['file']} ({entry['voice']}) measured {speaker.median_f0} Hz"
    )
    assert speaker.gender_confidence > 0.5


def test_no_speaker_is_left_unknown(monkeypatch):
    """The failure mode that caused the manual work: hedging to 'unknown'."""
    monkeypatch.setattr(gender, "_classify", lambda chunks, rate: None)

    unknowns = [
        entry["file"]
        for entry in _entries()
        if _profile(FIXTURES / entry["file"]).gender == "unknown"
    ]
    assert unknowns == []


def test_male_and_female_pitch_ranges_stay_separated():
    """Guards the threshold: if these groups ever meet, 160 Hz needs revisiting."""
    male, female = [], []
    for entry in _entries():
        speaker = _profile(FIXTURES / entry["file"])
        (male if entry["gender"] == "male" else female).append(speaker.median_f0)

    assert max(male) < gender.F0_THRESHOLD < min(female)
