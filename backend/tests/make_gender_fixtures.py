"""Generate real speech fixtures for gender detection, using ElevenLabs TTS.

Synthetic tones prove nothing about a gender classifier - the whole difficulty is
real voices near the middle of the range. This renders a handful of voices whose
gender ElevenLabs already labels, so the fixtures come with ground truth.

Run once:  python -m tests.make_gender_fixtures
Costs a few cents. Output lands in tests/fixtures/ and is git-ignored.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app.pipeline import tts, voices  # noqa: E402

FIXTURES = Path(__file__).resolve().parent / "fixtures"

LINES = {
    "hi": "नमस्ते, आज की मुख्य खबरों में आपका स्वागत है। सरकार ने आज एक बड़ा फैसला लिया है।",
    "en": "Good evening and welcome to the news. The government announced a major decision today.",
}

PER_GENDER = 4


def main() -> None:
    FIXTURES.mkdir(exist_ok=True)
    catalog = voices.fetch_voices()

    picked = []
    for gender in ("male", "female"):
        matching = [v for v in catalog if v.get("gender") == gender]
        picked.extend(matching[:PER_GENDER])

    manifest = []
    for index, voice in enumerate(picked):
        for lang, text in LINES.items():
            name = f"{voice['gender']}_{index}_{lang}.wav"
            dest = FIXTURES / name
            if dest.exists():
                print(f"skip {name}")
            else:
                print(f"render {name} ({voice['name'][:30]})")
                tts.synthesize(text, voice["voice_id"], "eleven_multilingual_v2", 1.0, dest)
            manifest.append(
                {
                    "file": name,
                    "gender": voice["gender"],
                    "voice": voice["name"],
                    "language": lang,
                }
            )

    (FIXTURES / "manifest.json").write_text(
        json.dumps(manifest, indent=2, ensure_ascii=False), encoding="utf-8"
    )
    print(f"\n{len(manifest)} fixtures in {FIXTURES}")


if __name__ == "__main__":
    main()
