from __future__ import annotations

import json

from ..config import get_settings
from ..models import Segment, Speaker

LANGUAGE_NAMES = {"hi": "Hindi", "en": "English"}

BATCH_SIZE = 10
CONTEXT_SIZE = 2          # preceding segments sent for context, not re-translated
OVERRUN_RATIO = 1.35      # past this the segment gets one shortening retry
UNDERRUN_RATIO = 0.70     # below this it gets one lengthening retry

# Short utterances are exempt from all of the "fill the slot" machinery. A two
# word reply has no slack to fill, and asking for a fuller rendering makes the
# model borrow from the surrounding context - which comes back as four or five
# words that then have to be sped up 1.5x to fit. Brevity is the correct
# translation there, not a shortfall to be corrected.
TERSE_SECONDS = 2.0
TERSE_WORDS = 5

# A line far under its budget is the root cause of a dub that stops early:
# no amount of slowing or pause-widening can honestly fill a slot the
# translation simply has too few words for. Fixing it here is better than
# stretching thin audio later.

# Rough delivery rate of the TTS voices, used to turn a time slot into a
# character budget. Devanagari packs more sound per character than Latin.
CHARS_PER_SECOND = {"hi": 15.0, "en": 16.0}


class TranslationError(RuntimeError):
    pass


def is_terse(segment) -> bool:
    """A segment with no slack: too short, or too few words, to pad."""
    return (
        segment.duration <= TERSE_SECONDS
        or len(segment.text.split()) <= TERSE_WORDS
    )


def char_budget(
    seconds: float, target_language: str, voice_id: str | None = None
) -> int:
    """Characters that will fill `seconds` of speech.

    Prefers the rate this voice has actually been measured at; the constants are
    only a seed for a voice we have never rendered. Budgeting against a guess is
    what made every line come back systematically short for a fast voice.
    """
    rate = None
    if voice_id:
        from .. import preferences

        rate = preferences.speaking_rate(voice_id, target_language)
    if not rate:
        rate = CHARS_PER_SECOND.get(target_language, 15.0)
    return max(20, int(seconds * rate))


SYSTEM_PROMPT = """You translate live news broadcasts for dubbing.

Rules:
- Translate from {source} into {target}. Output natural spoken {target}, the way a news anchor would say it, not literal written translation.
- Keep every proper noun intact: politicians, parties, places, organisations. Use the spelling that {target} news outlets use.
- Translate ONLY the words in that segment. `context` is there so pronouns, names and terminology stay consistent - never fold its content into the segment you are translating, and never finish a neighbouring sentence on the speaker's behalf.
- The translation is read aloud over the original video, so each line must fit its time slot. Every segment gives a `budget` in characters.
- Segments marked `"terse": true` are short utterances - a name, a reply, an interjection, a fragment. Match the original's brevity exactly. Two spoken words become two or three, never five. Do NOT expand them toward the budget; for these the budget is a ceiling, not a target.
- For every other segment, aim to USE the budget - about 95-105% of it. Landing short is worse than landing slightly long: the dub then stops while the speaker is still visibly talking, which is the most obvious way a dub gives itself away. Overshooting slightly is barely noticeable.
- When a literal translation lands under budget, render it the fuller way a news anchor would say it - keep the natural connectives, qualifiers and honorifics rather than clipping to a headline. Never pad with invented facts, and never carry content over from another segment.
- Preserve the speaker's tone: a question stays a question, an interruption stays clipped.
- Never merge or split segments. Return exactly one translation per requested id.
- If a segment is already in {target}, return it cleaned up rather than re-translating.

Return JSON only: {{"translations": [{{"id": <int>, "text": "<translation>"}}]}}"""


def _client():
    settings = get_settings()
    if not settings.openai_api_key:
        raise TranslationError("OPENAI_API_KEY is not set")
    from openai import OpenAI

    return OpenAI(api_key=settings.openai_api_key, timeout=settings.request_timeout)


def _voice_for(speakers: list[Speaker], speaker_id: str) -> str | None:
    match = next((s for s in speakers if s.id == speaker_id), None)
    return match.voice_id if match else None


def _speaker_label(speakers: list[Speaker], speaker_id: str) -> str:
    match = next((s for s in speakers if s.id == speaker_id), None)
    return match.label if match else speaker_id


def _call(client, model: str, messages: list[dict], usage: dict) -> dict:
    resp = client.chat.completions.create(
        model=model,
        messages=messages,
        response_format={"type": "json_object"},
    )
    if resp.usage:
        usage["input"] += resp.usage.prompt_tokens or 0
        usage["output"] += resp.usage.completion_tokens or 0

    content = resp.choices[0].message.content or "{}"
    try:
        return json.loads(content)
    except json.JSONDecodeError as exc:
        raise TranslationError(f"model returned non-JSON: {content[:200]}") from exc


def translate_segments(
    segments: list[Segment],
    speakers: list[Speaker],
    source_language: str | None,
    target_language: str,
) -> dict:
    """Translate in context-overlapped batches, budgeting characters per slot.

    Batching with overlap is what keeps pronouns and names consistent across a
    conversation; translating each line alone produces a transcript that reads
    like it was assembled by strangers.
    """
    settings = get_settings()
    client = _client()
    model = settings.openai_model

    source = LANGUAGE_NAMES.get(source_language or "", source_language or "the source language")
    target = LANGUAGE_NAMES.get(target_language, target_language)
    system = SYSTEM_PROMPT.format(source=source, target=target)

    usage = {"input": 0, "output": 0}

    for start in range(0, len(segments), BATCH_SIZE):
        batch = segments[start : start + BATCH_SIZE]
        context = segments[max(0, start - CONTEXT_SIZE) : start]

        payload = {
            "context": [
                {
                    "speaker": _speaker_label(speakers, s.speaker),
                    "original": s.text,
                    "translation": s.translated,
                }
                for s in context
                if s.translated
            ],
            "segments": [
                {
                    "id": s.id,
                    "speaker": _speaker_label(speakers, s.speaker),
                    "seconds": round(s.duration, 2),
                    "budget": char_budget(
                        s.duration, target_language, _voice_for(speakers, s.speaker)
                    ),
                    "terse": is_terse(s),
                    "source_words": len(s.text.split()),
                    "text": s.text,
                }
                for s in batch
            ],
        }

        result = _call(
            client,
            model,
            [
                {"role": "system", "content": system},
                {"role": "user", "content": json.dumps(payload, ensure_ascii=False)},
            ],
            usage,
        )

        by_id = {int(t["id"]): (t.get("text") or "").strip() for t in result.get("translations", [])}
        for seg in batch:
            seg.translated = by_id.get(seg.id, seg.translated or "")

        # One retry for anything that came back far too long to fit its slot.
        budgets = {
            s.id: char_budget(s.duration, target_language, _voice_for(speakers, s.speaker))
            for s in batch
        }
        shortfalls = [
            s
            for s in batch
            if s.translated
            and not is_terse(s)
            and len(s.translated) < budgets[s.id] * UNDERRUN_RATIO
        ]
        if shortfalls:
            try:
                fuller = _call(
                    client,
                    model,
                    [
                        {"role": "system", "content": system},
                        {
                            "role": "user",
                            "content": json.dumps(
                                {
                                    "instruction": (
                                        "These translations are too short for the time "
                                        "the speaker takes, so the dub would finish early "
                                        "and leave them talking over silence. Re-render each "
                                        "one closer to its budget, in the fuller phrasing a "
                                        "news anchor would use. Keep the meaning and every "
                                        "proper noun. Do not invent facts or add new claims."
                                    ),
                                    "segments": [
                                        {
                                            "id": s.id,
                                            "budget": budgets[s.id],
                                            "seconds": round(s.duration, 2),
                                            "current": s.translated,
                                            "original": s.text,
                                        }
                                        for s in shortfalls
                                    ],
                                },
                                ensure_ascii=False,
                            ),
                        },
                    ],
                    usage,
                )
                expanded = {
                    int(t["id"]): (t.get("text") or "").strip()
                    for t in fuller.get("translations", [])
                }
                for seg in shortfalls:
                    candidate = expanded.get(seg.id)
                    # Only take it if it is actually fuller - the model sometimes
                    # returns the same line back.
                    if candidate and len(candidate) > len(seg.translated or ""):
                        seg.translated = candidate
            except TranslationError:
                # Not fatal: assembly widens the line's pauses instead.
                pass

        overruns = [
            s
            for s in batch
            if s.translated
            and len(s.translated) > char_budget(s.duration, target_language) * OVERRUN_RATIO
        ]
        if overruns:
            retry_payload = {
                "instruction": (
                    "These translations are too long to fit their time slots. "
                    "Rewrite each one shorter, at or under its budget, keeping the "
                    "meaning and all proper nouns. Drop filler and honorifics first."
                ),
                "segments": [
                    {
                        "id": s.id,
                        "budget": char_budget(
                        s.duration, target_language, _voice_for(speakers, s.speaker)
                    ),
                        "current": s.translated,
                        "original": s.text,
                    }
                    for s in overruns
                ],
            }
            try:
                shortened = _call(
                    client,
                    model,
                    [
                        {"role": "system", "content": system},
                        {"role": "user", "content": json.dumps(retry_payload, ensure_ascii=False)},
                    ],
                    usage,
                )
                tightened = {
                    int(t["id"]): (t.get("text") or "").strip()
                    for t in shortened.get("translations", [])
                }
                for seg in overruns:
                    if tightened.get(seg.id):
                        seg.translated = tightened[seg.id]
            except TranslationError:
                # A failed shortening pass is not fatal - assemble.py will speed
                # the clip up instead and flag the drift.
                pass

    return usage


def lengthen_segments(
    segments: list[Segment],
    speakers: list[Speaker],
    source_language: str | None,
    target_language: str,
) -> dict:
    """Ask for a fuller rendering of lines that rendered too short to fill their slot.

    Called after synthesis, once the real durations are known rather than
    estimated. Slowing the voice closes most of the gap, but a line with far too
    few words cannot be stretched into its slot without sounding dragged out -
    the honest fix there is more words, not slower ones.

    Terse lines are never sent here: a speaker taking three seconds over two
    words is speaking slowly, and the dub should match by slowing down.
    """
    if not segments:
        return {"input": 0, "output": 0}

    client = _client()
    settings = get_settings()
    usage = {"input": 0, "output": 0}

    source = LANGUAGE_NAMES.get(source_language or "", source_language or "the source language")
    target = LANGUAGE_NAMES.get(target_language, target_language)
    system = SYSTEM_PROMPT.format(source=source, target=target)

    payload = {
        "instruction": (
            "Each of these translations renders too short for the time the speaker "
            "takes, so the dubbed voice stops while they are still visibly talking. "
            "Rewrite each one longer, close to its budget, in the fuller phrasing a "
            "news anchor would use - keep the connectives, qualifiers and honorifics "
            "a literal translation drops. Keep the meaning and every proper noun "
            "exactly. Do not invent facts, and do not borrow content from any other "
            "segment."
        ),
        "segments": [
            {
                "id": s.id,
                "budget": char_budget(
                    s.duration, target_language, _voice_for(speakers, s.speaker)
                ),
                "seconds": round(s.duration, 2),
                "short_by_seconds": round(s.ends_early or 0.0, 2),
                "current": s.translated,
                "original": s.text,
            }
            for s in segments
        ],
    }

    try:
        result = _call(
            client,
            settings.openai_model,
            [
                {"role": "system", "content": system},
                {"role": "user", "content": json.dumps(payload, ensure_ascii=False)},
            ],
            usage,
        )
    except TranslationError:
        # Not fatal: the line keeps its current translation and assembly slows
        # the voice as far as it can instead.
        return usage

    fuller = {int(t["id"]): (t.get("text") or "").strip() for t in result.get("translations", [])}
    for segment in segments:
        candidate = fuller.get(segment.id)
        # Only take it if it is genuinely longer - the model sometimes returns
        # the same line back, and replacing it would cost a re-render for nothing.
        if candidate and len(candidate) > len(segment.translated or ""):
            segment.translated = candidate

    return usage
