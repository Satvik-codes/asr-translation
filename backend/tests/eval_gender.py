"""Measure gender detection accuracy on the real-speech fixtures.

Reports the pitch-only path and the model path side by side, so a change to
either is a number rather than an opinion.

    python -m tests.eval_gender
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import numpy as np  # noqa: E402
import soundfile as sf  # noqa: E402

from app.pipeline import gender  # noqa: E402

FIXTURES = Path(__file__).resolve().parent / "fixtures"


def main() -> None:
    manifest = json.loads((FIXTURES / "manifest.json").read_text(encoding="utf-8"))

    model, _ = gender._load_model()
    print(f"model loaded: {model is not None}\n")

    rows = []
    for entry in manifest:
        path = FIXTURES / entry["file"]
        signal, rate = sf.read(str(path), dtype="float64", always_2d=False)
        if signal.ndim > 1:
            signal = signal.mean(axis=1)

        chunks = [signal[i : i + rate * 6] for i in range(0, signal.size, rate * 6)]
        chunks = [c for c in chunks if c.size > rate]

        f0 = gender._median_f0(signal, rate)
        pitch_call, _ = gender._from_pitch(f0)

        predicted = gender._classify([c.astype(np.float32) for c in chunks], rate)
        model_call, confidence = predicted if predicted else ("unavailable", 0.0)

        rows.append(
            {
                "file": entry["file"],
                "truth": entry["gender"],
                "f0": f0,
                "pitch": pitch_call,
                "model": model_call,
                "confidence": confidence,
            }
        )

    print(f"{'file':<20} {'truth':<7} {'f0':>6}  {'pitch':<8} {'model':<8} conf")
    print("-" * 62)
    for row in rows:
        pitch_mark = "ok " if row["pitch"] == row["truth"] else "MISS"
        model_mark = "ok " if row["model"] == row["truth"] else "MISS"
        f0 = f"{row['f0']:.0f}" if row["f0"] else "  -"
        print(
            f"{row['file']:<20} {row['truth']:<7} {f0:>6}  "
            f"{row['pitch']:<8}{pitch_mark} {row['model']:<8}{model_mark} {row['confidence']:.2f}"
        )

    total = len(rows)
    pitch_ok = sum(r["pitch"] == r["truth"] for r in rows)
    model_ok = sum(r["model"] == r["truth"] for r in rows)

    print("-" * 62)
    print(f"pitch only : {pitch_ok}/{total} = {pitch_ok / total:.0%}")
    print(f"model      : {model_ok}/{total} = {model_ok / total:.0%}")


if __name__ == "__main__":
    main()
