#!/usr/bin/env python3
"""faster-whisper ASR bridge for sense-now.

stdin:  {"audioPath": "...", "videoKey": "...", "language": null, "offsetMs": 0, "chunkId": "000000"}
stdout: {"utterances": [{"startMs": 0, "endMs": 1200, "text": "...", "confidence": null}], ...}

Timestamps are chunk-local; the JS adapter adds offsetMs and assigns chunkId.
"""

from __future__ import annotations

import argparse
import hashlib
import importlib.metadata
import json
import os
import sys
from pathlib import Path

DEFAULT_MODEL = os.environ.get("DSH_WHISPER_MODEL", "Systran/faster-whisper-small")
DEFAULT_DEVICE = os.environ.get("DSH_WHISPER_DEVICE", "cpu")
DEFAULT_COMPUTE = os.environ.get("DSH_WHISPER_COMPUTE_TYPE", "int8")


def fail(message: str, code: int = 2) -> None:
    print(message, file=sys.stderr)
    raise SystemExit(code)


def import_backend():
    try:
        from faster_whisper import WhisperModel  # type: ignore
    except Exception as exc:  # noqa: BLE001
        fail(f"faster-whisper unavailable: {exc}")
    return WhisperModel


def collect_utterances(segments, offset_ms=0, limit_ms=float("inf")):
    utterances = []
    for seg in segments:
        text = str(seg.text or "").strip()
        if not text:
            continue
        start_ms = offset_ms + max(0, round(float(seg.start) * 1000))
        end_ms = min(limit_ms, max(start_ms, offset_ms + round(float(seg.end) * 1000)))
        if end_ms > start_ms or limit_ms == float("inf"):
            row = {"startMs": start_ms, "endMs": end_ms, "text": text, "confidence": None}
            words = []
            for word in getattr(seg, "words", None) or []:
                label = str(word.word or "").strip()
                if not label or word.start is None or word.end is None:
                    continue
                first = max(start_ms, offset_ms + round(float(word.start) * 1000))
                last = min(end_ms, offset_ms + round(float(word.end) * 1000))
                if last > first:
                    words.append({"text": label, "startMs": first, "endMs": last})
            if words:
                row["words"] = words
            utterances.append(row)
    return utterances


def transcribe_with_silero(audio_path, load_model, language, **priming):
    from faster_whisper.audio import decode_audio
    from faster_whisper.vad import VadOptions, get_speech_timestamps

    sample_rate = 16000
    audio = decode_audio(str(audio_path), sampling_rate=sample_rate)
    options = VadOptions(min_speech_duration_ms=150, min_silence_duration_ms=400, speech_pad_ms=120)
    chunks = get_speech_timestamps(audio, options, sampling_rate=sample_rate)
    spans = []
    utterances = []
    model = load_model() if chunks else None
    for chunk in chunks:
        start, end = int(chunk["start"]), int(chunk["end"])
        start_ms, end_ms = round(start * 1000 / sample_rate), round(end * 1000 / sample_rate)
        spans.append({"startMs": start_ms, "endMs": end_ms})
        segments, info = model.transcribe(audio[start:end], language=language, beam_size=1, vad_filter=False, word_timestamps=True, **priming)
        utterances.extend(collect_utterances(segments, start_ms, end_ms))
        language = language or info.language
    return utterances, language, {"provider": "silero", "spans": spans}


def main() -> None:
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:  # noqa: BLE001
            pass

    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--model", default=None)
    parser.add_argument("--deterministic", action="store_true", help="Use single-thread CPU and disable sampling fallback")
    args = parser.parse_args()

    if args.check:
        real_stdout = sys.stdout
        try:
            sys.stdout = sys.stderr
            import_backend()
        finally:
            sys.stdout = real_stdout
        print(json.dumps({
            "adapter": "faster-whisper",
            "model": os.environ.get("DSH_WHISPER_MODEL", DEFAULT_MODEL),
            "ok": True,
        }))
        return

    try:
        payload = json.load(sys.stdin)
    except Exception as exc:  # noqa: BLE001
        fail(f"invalid stdin JSON: {exc}")

    audio_path = Path(str(payload.get("audioPath") or ""))
    if not audio_path.is_file():
        fail(f"audioPath does not exist: {audio_path}")

    model_id = args.model or os.environ.get("DSH_WHISPER_MODEL", DEFAULT_MODEL)
    if args.model and not (Path(model_id) / "model.bin").is_file():
        fail("explicit --model requires an existing local model.bin; no implicit download")
    device = os.environ.get("DSH_WHISPER_DEVICE", DEFAULT_DEVICE)
    compute_type = os.environ.get("DSH_WHISPER_COMPUTE_TYPE", DEFAULT_COMPUTE)
    language = payload.get("language") or os.environ.get("DSH_WHISPER_LANGUAGE") or None
    prompt = payload.get("initial_prompt")
    priming = {"initial_prompt": prompt.strip()[:384]} if isinstance(prompt, str) and prompt.strip() else {}
    if args.deterministic:
        if device != "cpu":
            fail("deterministic acceptance requires CPU")
        priming["temperature"] = 0.0

    WhisperModel = import_backend()
    real_stdout = sys.stdout
    try:
        # Keep protocol stdout clean: model load/transcribe may print diagnostics.
        sys.stdout = sys.stderr
        def load_model():
            return WhisperModel(model_id, device=device, compute_type=compute_type,
                                **({"cpu_threads": 1} if args.deterministic else {}))

        vad = None
        if payload.get("vad") == "silero":
            utterances, language, vad = transcribe_with_silero(audio_path, load_model, language, **priming)
        else:
            model = load_model()
            try:
                segments, info = model.transcribe(str(audio_path), language=language, beam_size=1, vad_filter=True, **priming)
                utterances = collect_utterances(segments)
            except Exception:  # Existing offline callers permit recognition without VAD.
                segments, info = model.transcribe(str(audio_path), language=language, beam_size=1, vad_filter=False, **priming)
                utterances = collect_utterances(segments)
            language = info.language
        model_file = Path(model_id) / "model.bin"
        model_hash = None
        if model_file.is_file() and (vad is None or vad["spans"]):
            model_hash = hashlib.sha256(model_file.read_bytes()).hexdigest()
        out = {
            "utterances": utterances,
            "model": model_id,
            "language": language,
            "vad": vad,
            "input_sha256": hashlib.sha256(audio_path.read_bytes()).hexdigest(),
            "recognizer": {"provider": "faster-whisper", "version": importlib.metadata.version("faster-whisper"),
                "model": model_id, "device": device, "compute_type": compute_type,
                "model_sha256": model_hash,
                "confidence_calibrated": False},
        }
    except SystemExit:
        raise
    except Exception as exc:  # noqa: BLE001
        fail(f"faster-whisper inference failed: {exc}")
    finally:
        sys.stdout = real_stdout

    print(json.dumps(out, ensure_ascii=False, allow_nan=False))


if __name__ == "__main__":
    main()
