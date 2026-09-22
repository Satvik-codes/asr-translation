"""Slot boundaries and time-fitting maths.

Kept free of file and ffmpeg access so the timing rules - the part that decides
whether an interruption lands on the right sample - can be tested directly.

Two guarantees this module exists to provide:

1. A dubbed line starts at exactly the sample the original speaker started, and
   never plays past the sample the *next* speaker starts. If a woman cuts a man
   off mid-sentence, his dub stops there, hers begins there, with no overlap.
2. A line ends where the original line ended whenever that is achievable without
   an absurd speaking rate; it only borrows the following silence when the
   alternative would be chipmunk speech, and never borrows another speaker's time.
"""
from __future__ import annotations

from dataclasses import dataclass

from ..models import Segment


@dataclass(frozen=True)
class Slot:
    """The window a dubbed segment may occupy, in seconds."""

    start: float
    preferred_end: float  # where the original speaker stopped
    hard_end: float       # where the next speaker starts - never cross this

    @property
    def preferred(self) -> float:
        return max(0.0, self.preferred_end - self.start)

    @property
    def hard(self) -> float:
        return max(0.0, self.hard_end - self.start)


@dataclass(frozen=True)
class FitPlan:
    tempo: float           # atempo factor to apply (1.0 = untouched)
    target: float          # seconds the fitted clip should occupy
    truncated: float       # seconds of speech lost because even max tempo didn't fit
    fill: float = 0.0      # seconds of silence to spread through the line's pauses


def compute_slots(segments: list[Segment], total_duration: float) -> list[Slot]:
    """Give every segment a start, a preferred end and a hard boundary.

    The hard boundary is the next segment's start *whoever is speaking*. That is
    what makes interruptions exact: an overlapping original (next.start < this
    segment's end) produces a slot that stops at the interruption, not at the end
    of the interrupted sentence.
    """
    order = sorted(range(len(segments)), key=lambda i: segments[i].start)
    slots: list[Slot | None] = [None] * len(segments)

    for position, index in enumerate(order):
        segment = segments[index]
        start = max(0.0, segment.start)

        if position + 1 < len(order):
            next_start = segments[order[position + 1]].start
            # A genuinely simultaneous start is two people talking at once, not
            # an interruption. Collapsing this segment to nothing would silence
            # it entirely, so it keeps its own end and the two simply overlap -
            # which is what the original did.
            hard_end = next_start if next_start > start else segment.end
        else:
            hard_end = total_duration

        if total_duration > 0:
            hard_end = min(hard_end, total_duration)
        hard_end = max(start, hard_end)
        preferred_end = max(start, min(segment.end, hard_end))

        slots[index] = Slot(start=start, preferred_end=preferred_end, hard_end=hard_end)

    return [s for s in slots if s is not None]


def plan_fit(
    clip_seconds: float,
    slot: Slot,
    max_tempo_up: float,
    min_tempo_down: float,
    tail_pad: float = 0.0,
) -> FitPlan:
    """Work out how to make `clip_seconds` of speech occupy the slot.

    Preference order: land exactly on the original line's end; if that needs an
    unreasonable speed-up, borrow following silence up to the hard boundary; only
    if that is still not enough do we speed to the cap and truncate the remainder.
    """
    # Aim a little past where the speaker stopped rather than exactly on it.
    # Landing dead on the end leaves no room for the normal variation in a TTS
    # render, and the failure is one-sided: finishing late is barely noticeable,
    # finishing early is the thing that gives the dub away. The hard boundary at
    # the next speaker still caps this absolutely.
    preferred = min(slot.preferred + tail_pad, slot.hard) if slot.preferred > 0 else slot.preferred
    hard = slot.hard

    if clip_seconds <= 0 or hard <= 0:
        return FitPlan(tempo=1.0, target=max(0.0, preferred), truncated=0.0)

    # Nothing to borrow and nowhere to go.
    if preferred <= 0:
        target = hard
        tempo = min(max(clip_seconds / target, 1.0), max_tempo_up) if target > 0 else 1.0
        played = min(clip_seconds / tempo, target)
        return FitPlan(tempo=tempo, target=target, truncated=max(0.0, clip_seconds / tempo - played))

    if clip_seconds <= preferred:
        # Shorter than the original line - the common case translating a verbose
        # language into a terser one.
        #
        # Slowing alone cannot close a large gap: past roughly 0.8x speech turns
        # to sludge, so the factor is clamped. Whatever the clamp leaves over is
        # reported as `fill` and spread through the line's own pauses during
        # assembly, rather than dumped after the last word - which is what made
        # the dub stop dead while the original speaker was still talking.
        tempo = max(clip_seconds / preferred, min_tempo_down)
        stretched = clip_seconds / tempo
        return FitPlan(
            tempo=tempo,
            target=preferred,
            truncated=0.0,
            fill=max(0.0, preferred - stretched),
        )

    # Longer than the original line.
    needed = clip_seconds / preferred
    if needed <= max_tempo_up:
        return FitPlan(tempo=needed, target=preferred, truncated=0.0)

    # Too long to fit the original window at a sane rate - borrow the silence
    # that follows, but never past the hard boundary.
    wanted = clip_seconds / max_tempo_up
    target = min(hard, max(preferred, wanted))
    tempo = min(clip_seconds / target, max_tempo_up) if target > 0 else max_tempo_up

    fitted = clip_seconds / tempo
    truncated = max(0.0, fitted - target)
    return FitPlan(tempo=tempo, target=target, truncated=truncated)
