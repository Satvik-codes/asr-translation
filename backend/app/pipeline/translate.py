from __future__ import annotations

import json

from ..config import get_settings
from ..models import Segment, Speaker

LANGUAGE_NAMES = {"hi": "Hindi", "en": "English"}

BATCH_SIZE = 10
CONTEXT_SIZE = 2          # preceding segments sent for context, not re-translated
OVERRUN_RATIO = 1.35      # past this the segment gets one shortening retry

# Rough delivery rate of the TTS voices, used to turn a time slot into a
# character budget. Devanagari packs more sound per character than Latin.
CHARS_PER_SECOND = {"hi": 15.0, "en": 16.0}


class TranslationError(RuntimeError):
    pass


def char_budget(seconds: float, target_language: str) -> int:
    rate = CHARS_PER_SECOND.get(target_language, 15.0)
    return max(20, int(seconds * rate))


SYSTEM_PROMPT = """You translate live news broadcasts for dubbing.

Rules:
- Translate from {source} into {target}. Output natural spoken {target}, the way a news anchor would say it, not literal written translation.
- Keep every proper noun intact: politicians, parties, places, organisations. Use the spelling that {target} news outlets use.
- The translation is read aloud over the original video, so each line MUST fit its time slot. Every segment gives a `budget` in characters. Stay at or under it. Cut filler words and honorifics before you exceed the budget.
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
                    "budget": char_budget(s.duration, target_language),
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
                        "budget": char_budget(s.duration, target_language),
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
