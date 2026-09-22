"""Offline tests for the pipeline logic that does not call an API.

The cloud stages (Scribe, OpenAI, ElevenLabs TTS) are exercised end to end by the
manual run in the README; what is covered here is everything that decides whether
the dub lands in the right place: segmentation, gender estimation, slot maths and
assembly.
"""
from __future__ import annotations

import numpy as np
import pytest
import soundfile as sf

from app.models import Segment, Speaker
from app.pipeline import asr, assemble, gender, media, separation, translate, tts

SR = 16000


def voiced_tone(f0: float, seconds: float, rate: int = SR) -> np.ndarray:
    """A harmonic-rich tone - closer to a voice than a sine, so F0 trackers lock on."""
    t = np.linspace(0, seconds, int(rate * seconds), endpoint=False)
    signal = sum((1.0 / h) * np.sin(2 * np.pi * f0 * h * t) for h in range(1, 12))
    return (0.3 * signal / np.max(np.abs(signal))).astype(np.float64)


# --- segmentation -----------------------------------------------------------


def word(text, start, end, speaker="speaker_0", wtype="word"):
    return {"text": text, "start": start, "end": end, "speaker_id": speaker, "type": wtype}


def test_segments_split_on_speaker_change():
    payload = {
        "language_code": "ta",
        "words": [
            word("Hello", 0.0, 0.5, "speaker_0"),
            word(" ", 0.5, 0.5, "speaker_0", "spacing"),
            word("there", 0.5, 1.0, "speaker_0"),
            word("Reply", 1.1, 1.6, "speaker_1"),
        ],
    }
    segments = asr.words_to_segments(payload)

    assert len(segments) == 2
    assert segments[0].speaker == "speaker_0"
    assert segments[0].text == "Hello there"
    assert segments[1].speaker == "speaker_1"
    assert segments[0].language == "ta"


def test_segments_split_on_long_pause():
    payload = {
        "language_code": "ta",
        "words": [
            word("one", 0.0, 0.4),
            word("two", 0.5, 0.9),
            # 2s gap, well past MAX_GAP
            word("three", 2.9, 3.3),
        ],
    }
    segments = asr.words_to_segments(payload)
    assert len(segments) == 2
    assert segments[0].text == "onetwo"
    assert segments[1].start == pytest.approx(2.9)


def test_segments_ignore_audio_events():
    payload = {
        "language_code": "hi",
        "words": [
            word("(applause)", 0.0, 1.0, wtype="audio_event"),
            word("namaste", 1.0, 1.6),
        ],
    }
    segments = asr.words_to_segments(payload)
    assert len(segments) == 1
    assert segments[0].text == "namaste"


def test_segments_never_exceed_hard_max():
    words = [word(f"w{i}", i * 1.0, i * 1.0 + 0.5) for i in range(40)]
    payload = {"language_code": "en", "words": words}
    segments = asr.words_to_segments(payload)
    assert segments, "expected at least one segment"
    assert all(s.duration <= 21.0 for s in segments)


# --- gender detection -------------------------------------------------------


@pytest.mark.parametrize(
    "f0,expected",
    [(110.0, "male"), (135.0, "male"), (200.0, "female"), (230.0, "female")],
)
def test_pitch_fallback_classifies_gender(tmp_path, f0, expected, monkeypatch):
    """The no-model fallback path: a plain pitch threshold, no hedging.

    The old code widened an "unknown" band around the threshold, which is why
    every job needed hand-correcting. The model handles the genuinely ambiguous
    voices now, so the fallback is allowed to simply commit.
    """
    monkeypatch.setattr(gender, "_classify", lambda chunks, rate: None)

    audio = tmp_path / "audio.wav"
    sf.write(str(audio), voiced_tone(f0, 4.0), SR)

    segments = [Segment(id=0, start=0.5, end=3.5, speaker="s0", text="x")]
    speakers = gender.profile_speakers(audio, segments)

    assert len(speakers) == 1
    assert speakers[0].gender == expected
    assert speakers[0].gender_confidence > 0.5


def test_pitch_decides_outside_the_ambiguous_band(monkeypatch):
    """A clearly-pitched voice must not pay for a model lookup at all."""
    consulted = []

    def spy(chunks, rate):
        consulted.append(1)
        return ("female", 0.99)

    monkeypatch.setattr(gender, "_classify", spy)

    verdict, confidence = gender._decide(104.0, [np.zeros(16000, dtype=np.float32)], 16000)

    assert verdict == "male"
    assert confidence > 0.9
    assert consulted == [], "model was consulted for an unambiguous voice"


def test_model_is_consulted_inside_the_ambiguous_band(monkeypatch):
    """Right at the threshold the classifier gets the final say, when present."""
    monkeypatch.setattr(gender, "_classify", lambda chunks, rate: ("female", 0.94))

    verdict, confidence = gender._decide(155.0, [np.zeros(16000, dtype=np.float32)], 16000)

    assert verdict == "female"
    assert confidence == pytest.approx(0.94)


def test_ambiguous_voice_still_commits_without_a_model(monkeypatch):
    """No model available near the threshold: commit anyway, flag low confidence.

    Returning "unknown" here is what forced the manual pass over every video.
    """
    monkeypatch.setattr(gender, "_classify", lambda chunks, rate: None)

    verdict, confidence = gender._decide(155.0, [np.zeros(16000, dtype=np.float32)], 16000)

    assert verdict == "male"
    assert confidence == pytest.approx(0.55)


def test_speakers_numbered_by_who_speaks_first(tmp_path):
    """Speaker 1 is whoever opens the clip, not whoever talks most.

    Ordering by talk time made the labels move around between runs, so they
    could not be used to follow a panel discussion.
    """
    audio = tmp_path / "audio.wav"
    signal = np.concatenate([voiced_tone(210.0, 3.0), voiced_tone(120.0, 9.0)])
    sf.write(str(audio), signal, SR)

    segments = [
        # Talks briefly, but first.
        Segment(id=0, start=0.2, end=2.8, speaker="opener", text="hello"),
        # Talks far longer, but arrives second.
        Segment(id=1, start=3.2, end=11.8, speaker="rambler", text="at length"),
    ]
    speakers = gender.profile_speakers(audio, segments)

    assert speakers[0].id == "opener"
    assert speakers[0].label == "Speaker 1"
    assert speakers[1].id == "rambler"
    assert speakers[1].talk_time > speakers[0].talk_time  # despite talking more


def test_speaker_metadata_is_populated(tmp_path):
    audio = tmp_path / "audio.wav"
    signal = np.concatenate([voiced_tone(120.0, 6.0), voiced_tone(210.0, 2.0)])
    sf.write(str(audio), signal, SR)

    segments = [
        Segment(id=0, start=0.2, end=5.8, speaker="quiet_id", text="long"),
        Segment(id=1, start=6.2, end=7.8, speaker="loud_id", text="short"),
    ]
    speakers = gender.profile_speakers(audio, segments)

    assert speakers[0].label == "Speaker 1"
    assert speakers[0].id == "quiet_id"  # also the first to speak here
    assert speakers[0].talk_time > speakers[1].talk_time
    assert speakers[0].color != speakers[1].color


def test_gender_unknown_when_no_usable_audio(tmp_path):
    audio = tmp_path / "audio.wav"
    sf.write(str(audio), np.zeros(SR, dtype=np.float64), SR)

    segments = [Segment(id=0, start=0.0, end=0.1, speaker="s0", text="x")]
    speakers = gender.profile_speakers(audio, segments)
    assert speakers[0].gender == "unknown"
    assert speakers[0].gender_confidence == 0.0


# --- slot maths and time fitting --------------------------------------------


def test_atempo_filter_chains_beyond_ffmpeg_limit():
    assert media.atempo_filter(1.3) == "atempo=1.300000"
    assert media.atempo_filter(3.0) == "atempo=2.0,atempo=1.500000"
    assert media.atempo_filter(0.3).startswith("atempo=0.5")


def test_char_budget_scales_with_slot():
    assert translate.char_budget(10.0, "hi") == 150
    assert translate.char_budget(10.0, "en") == 160
    # Even a tiny slot gets a workable floor rather than an impossible budget.
    assert translate.char_budget(0.1, "hi") == 20


# --- assembly ---------------------------------------------------------------


def _write_clip(path, seconds, rate=media.SAMPLE_RATE):
    t = np.linspace(0, seconds, int(rate * seconds), endpoint=False)
    sf.write(str(path), (0.2 * np.sin(2 * np.pi * 220 * t)).astype(np.float32), rate)


def test_assemble_places_clips_at_their_start_time(tmp_path, monkeypatch):
    from app import store

    monkeypatch.setattr(store, "DATA_DIR", tmp_path)
    monkeypatch.setattr(assemble, "tts_path", lambda job, sid: tmp_path / f"seg_{sid}.wav")
    monkeypatch.setattr(assemble, "bed_path", lambda job: tmp_path / "no_bed.wav")

    segments = [
        Segment(id=0, start=1.0, end=2.0, speaker="s", text="a", translated="a", slot_end=2.0),
        Segment(id=1, start=4.0, end=5.0, speaker="s", text="b", translated="b", slot_end=5.0),
    ]
    _write_clip(tmp_path / "seg_0.wav", 1.0)
    _write_clip(tmp_path / "seg_1.wav", 1.0)

    dest = tmp_path / "dub.wav"
    metrics = assemble.assemble("job", segments, 8.0, dest)

    track, rate = sf.read(str(dest))
    # Silence where nobody speaks, sound where they do.
    assert np.max(np.abs(track[: int(0.9 * rate)])) < 0.01
    assert np.max(np.abs(track[int(1.1 * rate) : int(1.9 * rate)])) > 0.05
    assert np.max(np.abs(track[int(2.5 * rate) : int(3.5 * rate)])) < 0.01
    assert np.max(np.abs(track[int(4.1 * rate) : int(4.9 * rate)])) > 0.05

    assert metrics.segments_total == 2
    assert metrics.max_drift == pytest.approx(0.0, abs=0.02)


def test_assemble_clips_start_and_end_at_speaker_timestamps(tmp_path, monkeypatch):
    monkeypatch.setattr(assemble, "tts_path", lambda job, sid: tmp_path / f"seg_{sid}.wav")
    monkeypatch.setattr(assemble, "bed_path", lambda job: tmp_path / "no_bed.wav")

    # TTS must start exactly at seg.start, and finish at the speaker's end or
    # just inside the 150ms tail allowance - never before, never running away.
    segments = [
        Segment(id=0, start=2.0, end=5.0, speaker="s", text="a", translated="a", slot_end=5.0)
    ]
    _write_clip(tmp_path / "seg_0.wav", 3.0)

    assemble.assemble("job", segments, 6.0, tmp_path / "dub.wav")

    track, rate = sf.read(str(tmp_path / "dub.wav"))
    start_sample = int(2.0 * rate)
    # Silent before the speaker starts, audible through their turn.
    assert np.max(np.abs(track[:start_sample])) < 0.01
    assert np.max(np.abs(track[start_sample : int(5.0 * rate)])) > 0.05
    # Finishes no earlier than 5.0s and no later than the 0.15s tail allowance.
    assert np.max(np.abs(track[int(5.20 * rate) :])) < 0.01
    assert segments[0].ends_early == pytest.approx(0.0, abs=0.05)


def test_assemble_skips_untranslated_segments(tmp_path, monkeypatch):
    monkeypatch.setattr(assemble, "tts_path", lambda job, sid: tmp_path / f"seg_{sid}.wav")
    monkeypatch.setattr(assemble, "bed_path", lambda job: tmp_path / "no_bed.wav")
    segments = [Segment(id=0, start=0.0, end=1.0, speaker="s", text="a", translated="")]

    metrics = assemble.assemble("job", segments, 4.0, tmp_path / "dub.wav")
    track, _ = sf.read(str(tmp_path / "dub.wav"))

    assert np.max(np.abs(track)) == pytest.approx(0.0, abs=1e-6)
    assert metrics.median_drift == 0.0


def test_overlapping_clips_do_not_clip(tmp_path, monkeypatch):
    monkeypatch.setattr(assemble, "tts_path", lambda job, sid: tmp_path / f"seg_{sid}.wav")
    monkeypatch.setattr(assemble, "bed_path", lambda job: tmp_path / "no_bed.wav")

    # Two loud clips starting at the same instant would sum past full scale.
    segments = [
        Segment(id=i, start=0.0, end=2.0, speaker="s", text="x", translated="x", slot_end=2.0)
        for i in range(2)
    ]
    for i in range(2):
        t = np.linspace(0, 2.0, int(media.SAMPLE_RATE * 2.0), endpoint=False)
        sf.write(
            str(tmp_path / f"seg_{i}.wav"),
            (0.9 * np.sin(2 * np.pi * 220 * t)).astype(np.float32),
            media.SAMPLE_RATE,
        )

    assemble.assemble("job", segments, 4.0, tmp_path / "dub.wav")
    track, _ = sf.read(str(tmp_path / "dub.wav"))
    assert np.max(np.abs(track)) <= 1.0


# --- voice assignment -------------------------------------------------------


def test_voices_are_gender_matched_and_distinct(monkeypatch):
    from app.pipeline import voices

    catalog = [
        {"voice_id": "m1", "name": "Male One", "gender": "male", "accent": "american"},
        {"voice_id": "m2", "name": "Male Two", "gender": "male", "accent": "indian"},
        {"voice_id": "f1", "name": "Fem One", "gender": "female", "accent": "indian"},
    ]
    monkeypatch.setattr(voices, "fetch_voices", lambda force=False: catalog)

    speakers = [
        Speaker(id="a", label="Speaker 1", gender="male"),
        Speaker(id="b", label="Speaker 2", gender="male"),
        Speaker(id="c", label="Speaker 3", gender="female"),
    ]
    voices.assign_voices(speakers, "hi")

    assert {s.voice_id for s in speakers} == {"m1", "m2", "f1"}
    assert speakers[2].voice_id == "f1"
    # Two male speakers must not share a voice, or the dub is unfollowable.
    assert speakers[0].voice_id != speakers[1].voice_id
    # Hindi target prefers the Indian-accented male voice first.
    assert speakers[0].voice_id == "m2"


def test_manual_voice_choice_survives_reassignment(monkeypatch):
    from app.pipeline import voices

    catalog = [
        {"voice_id": "m1", "name": "Male One", "gender": "male", "accent": ""},
        {"voice_id": "m2", "name": "Male Two", "gender": "male", "accent": ""},
    ]
    monkeypatch.setattr(voices, "fetch_voices", lambda force=False: catalog)

    speakers = [
        Speaker(id="a", label="Speaker 1", gender="male", voice_id="m2",
                voice_name="Male Two", overridden=True),
        Speaker(id="b", label="Speaker 2", gender="male"),
    ]
    voices.assign_voices(speakers, "en")

    assert speakers[0].voice_id == "m2"   # untouched
    assert speakers[1].voice_id == "m1"   # avoids the taken one


# --- subtitles --------------------------------------------------------------


def test_srt_uses_translated_text_and_skips_blanks():
    segments = [
        Segment(id=0, start=0.0, end=1.5, speaker="s", text="original", translated="अनुवाद"),
        Segment(id=1, start=2.0, end=3.0, speaker="s", text="skipped", translated="   "),
    ]
    srt = assemble.to_srt(segments, translated=True)

    assert "अनुवाद" in srt
    assert "skipped" not in srt
    assert "00:00:00,000 --> 00:00:01,500" in srt
    assert srt.strip().startswith("1")


def test_srt_original_track():
    segments = [Segment(id=0, start=61.25, end=62.0, speaker="s", text="hello", translated="x")]
    srt = assemble.to_srt(segments, translated=False)
    assert "hello" in srt
    assert "00:01:01,250" in srt


# --- pre-selected voices ------------------------------------------------------


def _pref_catalog():
    return [
        {"voice_id": "m1", "name": "Male One", "gender": "male", "accent": "american"},
        {"voice_id": "m2", "name": "Male Two", "gender": "male", "accent": "indian"},
        {"voice_id": "f1", "name": "Fem One", "gender": "female", "accent": "indian"},
    ]


def test_preferred_voices_pin_speakers_in_order(monkeypatch):
    from app.pipeline import voices

    monkeypatch.setattr(voices, "fetch_voices", lambda force=False: _pref_catalog())

    speakers = [
        Speaker(id="a", label="Speaker 1", gender="male"),
        Speaker(id="b", label="Speaker 2", gender="male"),
        Speaker(id="c", label="Speaker 3", gender="female"),
    ]
    pinned = voices.apply_preferred_voices(speakers, ["f1", "", "m1"])

    assert pinned == 2
    assert speakers[0].voice_id == "f1" and speakers[0].overridden
    assert speakers[1].voice_id is None  # empty slot left for auto-assign
    assert speakers[2].voice_id == "m1" and speakers[2].overridden

    # Auto-assignment fills the gap without duplicating a pinned voice.
    voices.assign_voices(speakers, "hi")
    assert speakers[1].voice_id == "m2"
    assert speakers[0].voice_id == "f1"  # pinned choice survives


def test_preferred_voices_skip_unknown_and_duplicates(monkeypatch):
    from app.pipeline import voices

    monkeypatch.setattr(voices, "fetch_voices", lambda force=False: _pref_catalog())

    speakers = [
        Speaker(id="a", label="Speaker 1", gender="male"),
        Speaker(id="b", label="Speaker 2", gender="male"),
        Speaker(id="c", label="Speaker 3", gender="female"),
    ]
    pinned = voices.apply_preferred_voices(speakers, ["nope", "m1", "m1"])

    assert pinned == 1
    assert speakers[0].voice_id is None
    assert speakers[1].voice_id == "m1"
    assert speakers[2].voice_id is None  # duplicate skipped, not double-booked


def test_create_job_validates_preferred_voices(monkeypatch, tmp_path):
    from fastapi.testclient import TestClient

    from app import store
    from app.api import jobs as jobs_module
    from app.main import app
    from app.pipeline import voices

    monkeypatch.setattr(store, "DATA_DIR", tmp_path)
    monkeypatch.setattr(jobs_module, "_run_async", lambda *a, **k: None)
    monkeypatch.setattr(voices, "fetch_voices", lambda force=False: _pref_catalog())

    client = TestClient(app, raise_server_exceptions=False)

    bad = client.post(
        "/api/jobs",
        files={"file": ("test.mp4", b"data")},
        data={"target_language": "hi", "preferred_voices": "m1,nope"},
    )
    assert bad.status_code == 400

    ok = client.post(
        "/api/jobs",
        files={"file": ("test.mp4", b"data")},
        data={"target_language": "hi", "preferred_voices": "m1,,f1"},
    )
    assert ok.status_code == 200
    job = store.load_job(ok.json()["id"])
    assert job is not None
    assert job.preferred_voices == ["m1", "", "f1"]


# --- source separation ------------------------------------------------------


def test_default_backend_mutes_the_original_and_keeps_no_bed(tmp_path):
    """The shipped default: original speech gone, no background retained.

    The vocals file still has to be a readable wav - gender detection reads it,
    and an earlier version copied the raw mp4 here, which soundfile cannot open.
    """
    src = tmp_path / "src.wav"
    sf.write(str(src), voiced_tone(150.0, 2.0), SR)
    bed, vocals = tmp_path / "bed.wav", tmp_path / "vocals.wav"

    result = separation.separate(src, bed, vocals)

    assert result["method"] == "none"
    assert result["degraded"] is False  # deliberate, not a failure

    bed_audio, _ = sf.read(str(bed))
    assert np.max(np.abs(bed_audio)) == pytest.approx(0.0, abs=1e-6)

    voice_audio, voice_rate = sf.read(str(vocals))
    assert voice_rate == separation.GENDER_SAMPLE_RATE
    assert voice_audio.size > 0


def test_separation_device_falls_back_to_cpu(monkeypatch):
    monkeypatch.setattr(separation, "get_settings", lambda: type(
        "S", (), {"separation_device": "auto", "demucs_model": "htdemucs"})())
    # No torch/CUDA in the test environment - must not raise.
    assert separation._device() in ("cpu", "cuda")


# --- segmentation: pauses vs. real turn boundaries ---------------------------


def test_mid_sentence_breath_does_not_split_a_turn():
    """A hesitation pause is not the end of a turn.

    Splitting on it produced two-word fragments, and a fragment with almost no
    words of its own picks up context from its neighbours during translation.
    """
    payload = {
        "language_code": "ta",
        "words": [
            word("the", 0.0, 0.3),
            word("government", 0.3, 0.9),
            # 0.6s breath - long enough for the old 0.7s rule to be close, and
            # mid-sentence, so it must not split.
            word("announced", 1.5, 2.1),
            word("today", 2.1, 2.5),
        ],
    }
    segments = asr.words_to_segments(payload)
    assert len(segments) == 1, "a breath mid-sentence split the turn"


def test_pause_after_a_finished_sentence_does_split():
    payload = {
        "language_code": "ta",
        "words": [
            word("First sentence.", 0.0, 1.0),
            word("Second", 1.6, 2.0),
            word("sentence", 2.0, 2.4),
        ],
    }
    segments = asr.words_to_segments(payload)
    assert len(segments) == 2


def test_a_long_pause_always_ends_the_turn():
    payload = {
        "language_code": "ta",
        "words": [
            word("holding", 0.0, 0.6),
            # 1.4s: past HARD_GAP, a real turn boundary even mid-sentence.
            word("on", 2.0, 2.4),
        ],
    }
    assert len(asr.words_to_segments(payload)) == 2


def test_fragments_are_folded_back_into_their_turn():
    payload = {
        "language_code": "ta",
        "words": [
            word("Yes.", 0.0, 0.4),
            word("Absolutely right.", 0.6, 1.4),
        ],
    }
    segments = asr.words_to_segments(payload)

    assert len(segments) == 1
    assert segments[0].start == pytest.approx(0.0)
    assert segments[0].end == pytest.approx(1.4)
    assert "Yes." in segments[0].text and "Absolutely" in segments[0].text


def test_fragments_are_never_merged_across_speakers():
    """Merging across a speaker change would destroy the interruption boundary."""
    payload = {
        "language_code": "ta",
        "words": [
            word("Yes.", 0.0, 0.4, "neil"),
            word("No.", 0.6, 1.0, "lilly"),
        ],
    }
    segments = asr.words_to_segments(payload)

    assert len(segments) == 2
    assert segments[0].speaker == "neil"
    assert segments[1].speaker == "lilly"


def test_merged_segments_keep_dense_ordered_ids():
    payload = {
        "language_code": "ta",
        "words": [
            word("Yes.", 0.0, 0.3),
            word("Right.", 0.5, 0.9),
            word("Now the next point entirely.", 2.5, 5.0),
        ],
    }
    segments = asr.words_to_segments(payload)
    assert [s.id for s in segments] == list(range(len(segments)))


# --- translation: short lines must stay short --------------------------------


def test_short_utterances_are_marked_terse():
    """A two-word reply has no slack, so it is exempt from budget filling."""
    short = Segment(id=0, start=0.0, end=1.2, speaker="s", text="Yes indeed")
    assert translate.is_terse(short)


def test_long_sentences_are_not_terse():
    long_line = Segment(
        id=0, start=0.0, end=8.0, speaker="s",
        text="The government announced a major decision about the new policy today",
    )
    assert not translate.is_terse(long_line)


def test_a_wordy_but_brief_segment_is_still_terse():
    # Short in time, so there is no room to pad regardless of word count.
    rushed = Segment(id=0, start=0.0, end=1.5, speaker="s", text="one two three four five six")
    assert translate.is_terse(rushed)


# --- the confirmation gate knows when there is nothing left to ask -----------


def _gate_would_stop(speaker_count: int, preferred: list[str], confirm: bool) -> bool:
    """Mirror of the runner's gate condition, so the rule can be tested alone."""
    nothing_to_confirm = (
        speaker_count == 1 and bool(preferred) and bool(preferred[0])
    )
    return confirm and not nothing_to_confirm


def test_gate_is_skipped_for_a_lone_speaker_with_a_chosen_voice():
    """The only question the screen asks has already been answered on upload."""
    assert not _gate_would_stop(1, ["voice_a"], confirm=True)


def test_gate_still_stops_a_lone_speaker_with_no_voice_chosen():
    assert _gate_would_stop(1, [], confirm=True)
    assert _gate_would_stop(1, [""], confirm=True)


def test_gate_still_stops_when_other_speakers_remain_unassigned():
    """One pinned voice says nothing about the second and third speakers."""
    assert _gate_would_stop(3, ["voice_a"], confirm=True)


def test_gate_stays_off_when_the_user_unticked_it():
    assert not _gate_would_stop(3, [], confirm=False)
