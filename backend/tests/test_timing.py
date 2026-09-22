"""Timing guarantees: exact starts, exact cuts, and speaker-accurate interruptions.

These are the tests that matter for "when Lilly cuts Neil off, Neil stops on that
sample and Lilly starts on it". Everything here runs on real wav files through
real ffmpeg atempo, because the whole point is sample-level behaviour and a mock
would prove nothing.
"""
from __future__ import annotations

import numpy as np
import pytest
import soundfile as sf

from app.models import Segment
from app.pipeline import assemble
from app.pipeline.media import SAMPLE_RATE
from app.pipeline.timeline import Slot, compute_slots, plan_fit

MAX_UP = 1.60
MIN_DOWN = 0.85


def tone(seconds: float, freq: float = 220.0, lead_silence: float = 0.0) -> np.ndarray:
    lead = np.zeros(int(SAMPLE_RATE * lead_silence), dtype=np.float32)
    t = np.linspace(0, seconds, int(SAMPLE_RATE * seconds), endpoint=False)
    return np.concatenate([lead, (0.5 * np.sin(2 * np.pi * freq * t)).astype(np.float32)])


def first_sound(track: np.ndarray, threshold: float = 0.02) -> int | None:
    loud = np.flatnonzero(np.abs(track) > threshold)
    return int(loud[0]) if loud.size else None


def last_sound(track: np.ndarray, threshold: float = 0.02) -> int | None:
    loud = np.flatnonzero(np.abs(track) > threshold)
    return int(loud[-1]) if loud.size else None


# --- slot boundaries --------------------------------------------------------


def test_hard_boundary_is_the_next_speaker_start():
    segments = [
        Segment(id=0, start=0.0, end=10.0, speaker="neil", text="a"),
        Segment(id=1, start=4.0, end=8.0, speaker="lilly", text="b"),
    ]
    slots = compute_slots(segments, 12.0)

    # Neil is interrupted at 4.0 even though his sentence ran to 10.0.
    assert slots[0].hard_end == pytest.approx(4.0)
    assert slots[0].preferred_end == pytest.approx(4.0)
    # Lilly owns everything after, to the end of the video.
    assert slots[1].start == pytest.approx(4.0)
    assert slots[1].hard_end == pytest.approx(12.0)


def test_slot_prefers_own_end_but_keeps_following_silence_available():
    segments = [
        Segment(id=0, start=0.0, end=2.0, speaker="s", text="a"),
        Segment(id=1, start=6.0, end=7.0, speaker="s", text="b"),
    ]
    slots = compute_slots(segments, 10.0)

    assert slots[0].preferred_end == pytest.approx(2.0)  # where they stopped
    assert slots[0].hard_end == pytest.approx(6.0)       # silence is borrowable
    assert slots[0].preferred == pytest.approx(2.0)
    assert slots[0].hard == pytest.approx(6.0)


def test_slots_follow_playback_order_not_list_order():
    segments = [
        Segment(id=0, start=5.0, end=7.0, speaker="b", text="second"),
        Segment(id=1, start=0.0, end=3.0, speaker="a", text="first"),
    ]
    slots = compute_slots(segments, 9.0)

    # Segment 1 plays first, so its boundary is segment 0's start.
    assert slots[1].hard_end == pytest.approx(5.0)
    assert slots[0].hard_end == pytest.approx(9.0)


# --- fit planning -----------------------------------------------------------


def test_short_clip_stretches_gently_then_pads():
    slot = Slot(start=0.0, preferred_end=4.0, hard_end=8.0)
    plan = plan_fit(2.0, slot, MAX_UP, MIN_DOWN)

    assert plan.tempo == pytest.approx(MIN_DOWN)  # clamped, not stretched to 0.5
    assert plan.target == pytest.approx(4.0)
    assert plan.truncated == 0.0


def test_short_clip_is_slowed_not_left_hanging():
    """A dub that finishes early should stretch toward the original's end.

    Speeding up was already handled; without the matching slow-down a short
    line just stopped dead and left a hole where the speaker was still talking.
    """
    slot = Slot(start=0.0, preferred_end=4.0, hard_end=8.0)
    plan = plan_fit(3.4, slot, MAX_UP, MIN_DOWN)

    assert plan.tempo == pytest.approx(0.85, abs=0.01)  # slowed to fill
    assert plan.tempo < 1.0
    assert plan.target == pytest.approx(4.0)


def test_very_short_clip_slows_to_the_limit_then_pads():
    """Past the limit it pads instead - a crawl sounds worse than a pause."""
    slot = Slot(start=0.0, preferred_end=10.0, hard_end=12.0)
    plan = plan_fit(2.0, slot, MAX_UP, MIN_DOWN)

    assert plan.tempo == pytest.approx(MIN_DOWN)
    assert plan.target == pytest.approx(10.0)
    # 2s at 0.85 is ~2.35s of speech, so the rest of the slot becomes a pause,
    # which is what the original had there anyway.


def test_slightly_long_clip_fits_its_own_window():
    slot = Slot(start=0.0, preferred_end=4.0, hard_end=9.0)
    plan = plan_fit(5.0, slot, MAX_UP, MIN_DOWN)

    assert plan.tempo == pytest.approx(1.25)
    assert plan.target == pytest.approx(4.0)  # ends where the speaker ended
    assert plan.truncated == 0.0


def test_very_long_clip_borrows_following_silence_before_speeding_up():
    slot = Slot(start=0.0, preferred_end=4.0, hard_end=10.0)
    plan = plan_fit(12.0, slot, MAX_UP, MIN_DOWN)

    # 12s at the 1.6x cap needs 7.5s, and the silence allows it.
    assert plan.tempo == pytest.approx(MAX_UP, abs=0.01)
    assert plan.target == pytest.approx(7.5, abs=0.01)
    assert plan.truncated == pytest.approx(0.0, abs=0.01)


def test_long_clip_against_an_interruption_truncates_and_reports_it():
    # Interrupted after 2s with 12s of speech to deliver: impossible, so it must
    # be cut and the loss reported rather than spilling over the interrupter.
    slot = Slot(start=0.0, preferred_end=2.0, hard_end=2.0)
    plan = plan_fit(12.0, slot, MAX_UP, MIN_DOWN)

    assert plan.tempo == pytest.approx(MAX_UP)
    assert plan.target == pytest.approx(2.0)
    assert plan.truncated > 5.0


def test_zero_length_clip_is_harmless():
    slot = Slot(start=0.0, preferred_end=3.0, hard_end=5.0)
    plan = plan_fit(0.0, slot, MAX_UP, MIN_DOWN)
    assert plan.tempo == 1.0
    assert plan.truncated == 0.0


# --- silence trimming -------------------------------------------------------


def test_trim_silence_removes_leading_pad():
    clip = tone(1.0, lead_silence=0.5)
    trimmed = assemble.trim_silence(clip, SAMPLE_RATE)

    assert clip.size == pytest.approx(SAMPLE_RATE * 1.5, abs=SAMPLE_RATE * 0.02)
    # Within one 10 ms analysis window of the true speech length.
    assert trimmed.size == pytest.approx(SAMPLE_RATE * 1.0, abs=SAMPLE_RATE * 0.02)


def test_trim_silence_leaves_pure_silence_alone():
    silent = np.zeros(SAMPLE_RATE, dtype=np.float32)
    assert assemble.trim_silence(silent, SAMPLE_RATE).size == silent.size


# --- assembly: the guarantees that matter -----------------------------------


@pytest.fixture
def clips(tmp_path, monkeypatch):
    monkeypatch.setattr(assemble, "tts_path", lambda job, sid: tmp_path / f"seg_{sid}.wav")
    monkeypatch.setattr(assemble, "bed_path", lambda job: tmp_path / "missing_bed.wav")
    return tmp_path


def test_interrupted_speaker_is_cut_at_the_interruption_sample(clips):
    """Neil talks over Lilly's entry; his dub must stop where she starts."""
    segments = [
        Segment(id=0, start=0.0, end=10.0, speaker="neil", text="a", translated="a"),
        Segment(id=1, start=4.0, end=8.0, speaker="lilly", text="b", translated=""),
    ]
    # Ten seconds of speech for a slot that ends at 4.0.
    sf.write(str(clips / "seg_0.wav"), tone(10.0), SAMPLE_RATE)

    assemble.assemble("job", segments, 12.0, clips / "dub.wav")
    track, _ = sf.read(str(clips / "dub.wav"), dtype="float32")

    cut = int(round(4.0 * SAMPLE_RATE))
    # Audible right up to the interruption...
    assert np.max(np.abs(track[cut - 2000 : cut - 200])) > 0.05
    # ...and silent from it onward. No bleed over Lilly.
    assert np.max(np.abs(track[cut:])) < 1e-3
    assert segments[0].drift > 0  # the loss is reported, not hidden


def test_second_speaker_starts_on_the_exact_sample(clips):
    """Lilly's first sample of speech must land on her segment start."""
    segments = [
        Segment(id=0, start=0.0, end=4.0, speaker="neil", text="a", translated=""),
        Segment(id=1, start=4.0, end=8.0, speaker="lilly", text="b", translated="b"),
    ]
    # Half a second of TTS padding in front, which must be trimmed away.
    sf.write(str(clips / "seg_1.wav"), tone(3.0, freq=440.0, lead_silence=0.5), SAMPLE_RATE)

    assemble.assemble("job", segments, 12.0, clips / "dub.wav")
    track, _ = sf.read(str(clips / "dub.wav"), dtype="float32")

    expected = int(round(4.0 * SAMPLE_RATE))
    actual = first_sound(track)
    assert actual is not None
    # Inside 5 ms of the original speaker's first sample.
    assert abs(actual - expected) < SAMPLE_RATE * 0.005


def test_back_to_back_turns_do_not_overlap(clips):
    """Three turns, each over-long. None may bleed into the next."""
    segments = [
        Segment(id=0, start=0.0, end=3.0, speaker="a", text="x", translated="x"),
        Segment(id=1, start=3.0, end=6.0, speaker="b", text="y", translated="y"),
        Segment(id=2, start=6.0, end=9.0, speaker="a", text="z", translated="z"),
    ]
    for i in range(3):
        sf.write(str(clips / f"seg_{i}.wav"), tone(8.0), SAMPLE_RATE)

    assemble.assemble("job", segments, 9.0, clips / "dub.wav")

    for segment, boundary in zip(segments, [3.0, 6.0, 9.0]):
        # Nothing may be scheduled past its boundary.
        assert segment.slot_end <= boundary + 1e-6
        assert segment.start + (segment.tts_duration or 0) <= boundary + 1e-3


def test_dub_ends_at_or_just_past_the_original_line(clips):
    """A line must never finish before the speaker, and only just after.

    The tail allowance means "land in the window [end, end + 0.4s]" rather than
    exactly on the end - finishing early is the failure that matters, and aiming
    dead on the end left no room for TTS variation.
    """
    segments = [
        Segment(id=0, start=1.0, end=5.0, speaker="a", text="x", translated="x"),
        Segment(id=1, start=8.0, end=9.0, speaker="b", text="y", translated=""),
    ]
    sf.write(str(clips / "seg_0.wav"), tone(4.6), SAMPLE_RATE)  # 15% over its window

    assemble.assemble("job", segments, 10.0, clips / "dub.wav")
    track, _ = sf.read(str(clips / "dub.wav"), dtype="float32")

    end = last_sound(track)
    assert end is not None
    # Never before 5.0s; never more than the tail allowance past it.
    assert end >= int(round(5.0 * SAMPLE_RATE)) - SAMPLE_RATE * 0.02
    assert end <= int(round(5.15 * SAMPLE_RATE)) + SAMPLE_RATE * 0.02
    assert segments[0].ends_early == pytest.approx(0.0, abs=0.05)
    assert segments[0].drift == pytest.approx(0.0, abs=0.01)


def test_background_bed_is_mixed_under_the_dub(clips):
    bed = clips / "bed.wav"
    sf.write(str(bed), 0.1 * tone(10.0, freq=110.0), SAMPLE_RATE)

    segments = [Segment(id=0, start=2.0, end=4.0, speaker="a", text="x", translated="x")]
    sf.write(str(clips / "seg_0.wav"), tone(2.0), SAMPLE_RATE)

    assemble.assemble("job", segments, 10.0, clips / "dub.wav", background=bed)
    track, _ = sf.read(str(clips / "dub.wav"), dtype="float32")

    # Bed audible where nobody speaks, and louder where the dub sits on top.
    quiet = np.max(np.abs(track[: int(1.5 * SAMPLE_RATE)]))
    assert 0.01 < quiet < 0.2
    assert np.max(np.abs(track[int(2.5 * SAMPLE_RATE) : int(3.5 * SAMPLE_RATE)])) > quiet


def test_missing_bed_still_produces_a_full_length_track(clips):
    segments = [Segment(id=0, start=0.5, end=2.0, speaker="a", text="x", translated="x")]
    sf.write(str(clips / "seg_0.wav"), tone(1.5), SAMPLE_RATE)

    assemble.assemble("job", segments, 6.0, clips / "dub.wav")
    info = sf.info(str(clips / "dub.wav"))
    assert info.frames >= int(6.0 * SAMPLE_RATE)


# --- re-dub: only the changed speaker is re-recorded -------------------------


def test_changing_one_speakers_voice_rerecords_only_their_lines(tmp_path, monkeypatch):
    """Switching Speaker 2's voice must re-render Speaker 2 and reuse the rest.

    This is what makes the confirmation dialog honest ("only this speaker is
    charged for again") and it is also the mechanism that makes a voice change
    visibly do something at all.
    """
    from app.models import Speaker
    from app.pipeline import tts

    monkeypatch.setattr(tts, "tts_path", lambda job, sid: tmp_path / f"seg_{sid}.wav")

    rendered: list[int] = []

    def fake_synthesize(text, voice_id, model, speed, dest, client=None):
        # Record which segment was actually sent to the API.
        rendered.append(int(dest.stem.split("_")[1]))
        sf.write(str(dest), tone(1.0), SAMPLE_RATE)
        return 1.0

    monkeypatch.setattr(tts, "synthesize", fake_synthesize)

    segments = [
        Segment(id=0, start=0.0, end=2.0, speaker="a", text="x", translated="hello"),
        Segment(id=1, start=2.0, end=4.0, speaker="b", text="y", translated="there"),
        Segment(id=2, start=4.0, end=6.0, speaker="a", text="z", translated="again"),
    ]
    speakers = [
        Speaker(id="a", label="Speaker 1", gender="male", voice_id="voice_a"),
        Speaker(id="b", label="Speaker 2", gender="female", voice_id="voice_b"),
    ]

    tts.synthesize_all("job", segments, speakers, 8.0, "model")
    # A line may be rendered twice - once at 1.0, once at a corrected speed -
    # so the guarantee is about which lines were sent, not how many calls.
    assert sorted(set(rendered)) == [0, 1, 2]

    # Speaker 2 switches voice; nobody else changes.
    rendered.clear()
    speakers[1].voice_id = "voice_b_new"
    tts.synthesize_all("job", segments, speakers, 8.0, "model")

    assert set(rendered) == {1}, "expected only Speaker 2's line to be re-recorded"


def test_editing_one_line_rerecords_only_that_line(tmp_path, monkeypatch):
    from app.models import Speaker
    from app.pipeline import tts

    monkeypatch.setattr(tts, "tts_path", lambda job, sid: tmp_path / f"seg_{sid}.wav")

    rendered: list[int] = []

    def fake_synthesize(text, voice_id, model, speed, dest, client=None):
        rendered.append(int(dest.stem.split("_")[1]))
        sf.write(str(dest), tone(1.0), SAMPLE_RATE)
        return 1.0

    monkeypatch.setattr(tts, "synthesize", fake_synthesize)

    segments = [
        Segment(id=0, start=0.0, end=2.0, speaker="a", text="x", translated="one"),
        Segment(id=1, start=2.0, end=4.0, speaker="a", text="y", translated="two"),
    ]
    speakers = [Speaker(id="a", label="Speaker 1", gender="male", voice_id="voice_a")]

    tts.synthesize_all("job", segments, speakers, 6.0, "model")
    rendered.clear()

    segments[1].translated = "two, corrected"
    tts.synthesize_all("job", segments, speakers, 6.0, "model")

    assert set(rendered) == {1}


# --- short lines must still fill the original speaker's window --------------


def phrases(*, phrase: float, gap: float, count: int, freq: float = 220.0) -> np.ndarray:
    """Speech-shaped clip: bursts of tone separated by real pauses."""
    parts = []
    for i in range(count):
        if i:
            parts.append(np.zeros(int(SAMPLE_RATE * gap), dtype=np.float32))
        parts.append(tone(phrase, freq=freq))
    return np.concatenate(parts)


def test_plan_reports_fill_when_slowing_alone_cannot_reach_the_end():
    """The English is far shorter than the Tamil: report the leftover gap."""
    slot = Slot(start=0.0, preferred_end=10.0, hard_end=12.0)
    plan = plan_fit(4.0, slot, MAX_UP, MIN_DOWN)

    assert plan.tempo == pytest.approx(MIN_DOWN)       # slowed as far as sensible
    assert plan.target == pytest.approx(10.0)
    # 4s at 0.85 is ~4.7s, so ~5.3s still has to come from somewhere.
    assert plan.fill == pytest.approx(10.0 - 4.0 / MIN_DOWN, abs=0.05)


def test_no_fill_reported_when_slowing_already_reaches_the_end():
    slot = Slot(start=0.0, preferred_end=4.0, hard_end=8.0)
    plan = plan_fit(3.8, slot, MAX_UP, MIN_DOWN)
    assert plan.fill == pytest.approx(0.0, abs=0.01)


def test_fill_widens_the_pauses_not_the_tail():
    """The added silence must land between phrases, not after the last word."""
    clip = phrases(phrase=0.5, gap=0.15, count=4)   # ~2.45s
    target = int(SAMPLE_RATE * 4.0)

    filled = assemble._fill_pauses(clip, SAMPLE_RATE, target)

    assert filled.size >= target - 10
    # The final phrase should now end near the end of the slot, not early.
    end = last_sound(filled)
    assert end is not None
    assert end > target * 0.9, "speech still stops well before the slot ends"


def test_fill_falls_back_to_the_tail_when_there_are_no_pauses():
    clip = tone(1.0)  # one continuous burst, nowhere to insert
    target = int(SAMPLE_RATE * 2.0)

    filled = assemble._fill_pauses(clip, SAMPLE_RATE, target)
    assert filled.size == target


def test_internal_pauses_ignores_the_trailing_silence():
    clip = np.concatenate([tone(0.5), np.zeros(int(SAMPLE_RATE * 0.5), dtype=np.float32)])
    # The gap at the end is the end of the line, not a breath to widen.
    assert assemble._internal_pauses(clip, SAMPLE_RATE) == []


def test_short_dub_runs_to_the_end_of_the_speakers_turn(clips):
    """End to end: a 2.5s dub in a 6s turn must not stop at 3s."""
    segments = [
        Segment(id=0, start=0.0, end=6.0, speaker="a", text="x", translated="x"),
        Segment(id=1, start=8.0, end=9.0, speaker="b", text="y", translated=""),
    ]
    sf.write(str(clips / "seg_0.wav"), phrases(phrase=0.5, gap=0.15, count=4), SAMPLE_RATE)

    assemble.assemble("job", segments, 10.0, clips / "dub.wav")
    track, _ = sf.read(str(clips / "dub.wav"), dtype="float32")

    end = last_sound(track)
    assert end is not None
    # Previously this landed near 3s and left three seconds of dead air.
    assert end > int(SAMPLE_RATE * 5.0), (
        f"dub ends at {end / SAMPLE_RATE:.2f}s but the speaker talks to 6.0s"
    )
    # May use the tail allowance, but never reaches the next speaker at 8.0s.
    assert end < int(SAMPLE_RATE * 6.20)


def test_unchanged_segments_are_not_re_rendered_at_all(tmp_path, monkeypatch):
    """A re-dub must not re-send lines whose text and voice are identical.

    This is what keeps changing one speaker cheap and quick; without it every
    re-dub re-rendered the whole video, which is what made it feel hung.
    """
    from app.models import Speaker
    from app.pipeline import tts

    monkeypatch.setattr(tts, "tts_path", lambda job, sid: tmp_path / f"seg_{sid}.wav")
    calls: list[int] = []

    def fake_synthesize(text, voice_id, model, speed, dest, client=None):
        calls.append(int(dest.stem.split("_")[1]))
        sf.write(str(dest), tone(1.0), SAMPLE_RATE)
        return 1.0

    monkeypatch.setattr(tts, "synthesize", fake_synthesize)

    segments = [
        Segment(id=i, start=i * 2.0, end=i * 2.0 + 2.0, speaker="a", text="x", translated=f"line {i}")
        for i in range(6)
    ]
    speakers = [Speaker(id="a", label="Speaker 1", gender="male", voice_id="v1")]

    tts.synthesize_all("job", segments, speakers, 12.0, "model")
    assert sorted(set(calls)) == list(range(6))

    calls.clear()
    characters = tts.synthesize_all("job", segments, speakers, 12.0, "model")
    assert calls == [], "nothing changed, so nothing should have been sent"
    assert characters == 0


def test_progress_reaches_every_segment(tmp_path, monkeypatch):
    """Progress must account for cached segments too, or the bar stalls."""
    from app.models import Speaker
    from app.pipeline import tts

    monkeypatch.setattr(tts, "tts_path", lambda job, sid: tmp_path / f"seg_{sid}.wav")
    monkeypatch.setattr(
        tts,
        "synthesize",
        lambda text, voice_id, model, speed, dest, client=None: (
            sf.write(str(dest), tone(1.0), SAMPLE_RATE) or 1.0
        ),
    )

    seen: list[tuple[int, int]] = []
    segments = [
        Segment(id=i, start=i * 2.0, end=i * 2.0 + 2.0, speaker="a", text="x", translated=f"l{i}")
        for i in range(4)
    ]
    speakers = [Speaker(id="a", label="Speaker 1", gender="male", voice_id="v1")]

    tts.synthesize_all("job", segments, speakers, 8.0, "model", on_progress=lambda d, t: seen.append((d, t)))

    assert seen, "no progress was reported"
    assert seen[-1] == (4, 4), f"progress ended at {seen[-1]}, expected (4, 4)"


# --- never finish before the speaker does ------------------------------------

TAIL = 0.15


def test_target_aims_just_past_the_speakers_end():
    """Landing dead on the end leaves no room for TTS variation."""
    slot = Slot(start=0.0, preferred_end=4.0, hard_end=10.0)
    plan = plan_fit(4.0, slot, MAX_UP, MIN_DOWN, TAIL)

    assert plan.target == pytest.approx(4.15)


def test_tail_allowance_never_crosses_the_next_speaker():
    """The hard boundary outranks the tail: an interruption still cuts clean."""
    slot = Slot(start=0.0, preferred_end=4.0, hard_end=4.05)
    plan = plan_fit(4.0, slot, MAX_UP, MIN_DOWN, TAIL)

    assert plan.target <= 4.05


def test_a_clip_well_under_its_slot_is_slowed_not_padded():
    slot = Slot(start=0.0, preferred_end=5.0, hard_end=9.0)
    plan = plan_fit(3.0, slot, MAX_UP, 0.70, TAIL)

    assert plan.tempo < 1.0
    # 3s at 0.70 is ~4.3s, so slowing does most of the work rather than silence.
    assert 3.0 / plan.tempo > 4.0


def test_speech_end_ignores_trailing_silence():
    """The question is when the voice stops talking, not when the file ends."""
    clip = np.concatenate([tone(1.0), np.zeros(int(SAMPLE_RATE * 2.0), dtype=np.float32)])
    assert assemble.speech_end(clip, SAMPLE_RATE) == pytest.approx(1.0, abs=0.03)


def test_speech_end_of_pure_silence_is_zero():
    assert assemble.speech_end(np.zeros(SAMPLE_RATE, dtype=np.float32), SAMPLE_RATE) == 0.0


def test_a_line_that_fits_reports_no_early_ending(clips):
    segments = [
        Segment(id=0, start=0.0, end=4.0, speaker="a", text="x", translated="x"),
        Segment(id=1, start=8.0, end=9.0, speaker="b", text="y", translated=""),
    ]
    # 4.2s of speech for a 4s line: lands just past the end, as intended.
    sf.write(str(clips / "seg_0.wav"), tone(4.2), SAMPLE_RATE)

    metrics = assemble.assemble("job", segments, 10.0, clips / "dub.wav")

    assert segments[0].ends_early == pytest.approx(0.0, abs=0.05)
    assert metrics.segments_ending_early == 0


def test_a_line_too_short_to_stretch_is_reported_not_hidden(clips):
    """Silence is the last resort, and when it is used it must be visible."""
    segments = [
        Segment(id=0, start=0.0, end=10.0, speaker="a", text="x", translated="x"),
        Segment(id=1, start=14.0, end=15.0, speaker="b", text="y", translated=""),
    ]
    # 1s of speech for a 10s turn: unreachable even at the slow floor.
    sf.write(str(clips / "seg_0.wav"), tone(1.0), SAMPLE_RATE)

    metrics = assemble.assemble("job", segments, 16.0, clips / "dub.wav")

    assert segments[0].ends_early > 5.0
    assert metrics.segments_ending_early == 1
    assert metrics.max_ends_early == pytest.approx(segments[0].ends_early, abs=0.01)


def test_a_clip_with_no_pauses_still_reaches_further(clips):
    """A continuous line has no breath to widen, so slowing has to carry it."""
    segments = [
        Segment(id=0, start=0.0, end=4.0, speaker="a", text="x", translated="x"),
        Segment(id=1, start=8.0, end=9.0, speaker="b", text="y", translated=""),
    ]
    sf.write(str(clips / "seg_0.wav"), tone(3.0), SAMPLE_RATE)  # one unbroken tone

    assemble.assemble("job", segments, 10.0, clips / "dub.wav")
    track, _ = sf.read(str(clips / "dub.wav"), dtype="float32")

    # Previously this stopped at 3.0s and left a second of dead air.
    assert last_sound(track) > int(SAMPLE_RATE * 3.6)


def test_interruption_still_cuts_exactly_despite_the_tail_allowance(clips):
    segments = [
        Segment(id=0, start=0.0, end=10.0, speaker="neil", text="a", translated="a"),
        Segment(id=1, start=4.0, end=8.0, speaker="lilly", text="b", translated=""),
    ]
    sf.write(str(clips / "seg_0.wav"), tone(10.0), SAMPLE_RATE)

    assemble.assemble("job", segments, 12.0, clips / "dub.wav")
    track, _ = sf.read(str(clips / "dub.wav"), dtype="float32")

    cut = int(round(4.0 * SAMPLE_RATE))
    assert np.max(np.abs(track[cut:])) < 1e-3
