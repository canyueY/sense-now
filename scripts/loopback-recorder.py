#!/usr/bin/env python3
"""
loopback-recorder.py — 可选 WASAPI loopback 录音（显式启动，不静默后台）。

--check 仅探测依赖，不录音。
--continuous 连续分段（约 30s），直到 SIGTERM/SIGINT。
未安装 soundcard / pyaudiowpatch 时以 JSON unavailable 退出，不拖垮插件加载。
"""

from __future__ import annotations

import argparse
import array
import json
import os
import signal
import sys
import time
import threading
import wave
from pathlib import Path

SAMPLE_RATE = 16000
CHANNELS = 1
SEGMENT_SEC = 30
BLOCK_SEC = 0.5
MAX_DEVICE_RETRIES = 3

_stop = False
_partial: list[int] = []
_out_dir: Path | None = None
_seg_idx = 0
_mono_start = 0.0
_wall_seg_start = 0.0


def _control_stdin():
    global _stop
    for line in sys.stdin:
        if line.strip() == "stop":
            _stop = True
            return


def emit(obj: dict) -> None:
    line = json.dumps(obj, ensure_ascii=False)
    if len(line) > 16_000:
        line = json.dumps({"type": "error", "reason": "event_too_large"}, ensure_ascii=False)
    sys.stdout.write(line + "\n")
    sys.stdout.flush()


def fail(msg: str, code: int = 1) -> None:
    emit({"type": "error", "ok": False, "reason": "failed", "detail": str(msg)[:500]})
    sys.exit(code)


def check_deps(mic_input: bool = False) -> dict:
    if mic_input:
        if sys.platform != "win32":
            return {"ok": False, "reason": "unavailable", "detail": "WASAPI microphone input requires Windows"}
        try:
            import sounddevice as sd
            from scipy.signal import resample_poly  # noqa: F401
            return {"ok": True, "backends": ["sounddevice"], "sampleRate": SAMPLE_RATE,
                    "channels": CHANNELS, "devices": microphone_devices(sd)}
        except (ImportError, RuntimeError, ValueError, OSError) as exc:
            return {"ok": False, "reason": "unavailable", "detail": str(exc)[:300]}
    backends = []
    errors = []
    try:
        import soundcard  # type: ignore  # noqa: F401
        backends.append("soundcard")
    except Exception as exc:  # noqa: BLE001
        errors.append(f"soundcard:{exc}")
    try:
        import pyaudiowpatch  # type: ignore  # noqa: F401
        backends.append("pyaudiowpatch")
    except Exception as exc:  # noqa: BLE001
        errors.append(f"pyaudiowpatch:{exc}")
    if not backends:
        return {
            "ok": False,
            "reason": "unavailable",
            "detail": "no loopback backend; install soundcard or pyaudiowpatch",
            "errors": errors[:4],
        }
    return {"ok": True, "backends": backends, "sampleRate": SAMPLE_RATE, "channels": CHANNELS}


def atomic_write_wav(path: Path, frames: bytes, sample_rate: int = SAMPLE_RATE) -> None:
    tmp = path.with_suffix(path.suffix + ".tmp")
    with wave.open(str(tmp), "wb") as wf:
        wf.setnchannels(CHANNELS)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(frames)
    os.replace(tmp, path)


def flush_partial() -> None:
    global _seg_idx, _partial
    if not _out_dir or not _partial:
        return
    pcm = array.array("h", _partial)
    raw = pcm.tobytes()
    n = len(pcm)
    name = f"seg_{_seg_idx:05d}.wav"
    path = _out_dir / name
    wall_end = time.time()
    mono_end = time.monotonic()
    atomic_write_wav(path, raw)
    sidecar = {
        "file": name,
        "sampleCount": n,
        "sampleRate": SAMPLE_RATE,
        "wallStart": _wall_seg_start,
        "wallEnd": wall_end,
        "monotonicStart": _mono_start,
        "monotonicEnd": mono_end,
        "segmentIndex": _seg_idx,
        "partial": True,
    }
    ( _out_dir / f"{name}.json").write_text(json.dumps(sidecar, ensure_ascii=False), encoding="utf-8")
    emit({"type": "segment", **sidecar})
    _seg_idx += 1
    _partial = []


def _on_signal(signum, _frame) -> None:  # noqa: ANN001
    global _stop
    _stop = True
    emit({"type": "signal", "signum": int(signum)})


def microphone_devices(sd):
    hosts = sd.query_hostapis()
    return [
        {"index": index, "name": spec["name"], "nativeSampleRate": int(spec["default_samplerate"]),
         "maxChannels": spec["max_input_channels"], "default": index == hosts[spec["hostapi"]]["default_input_device"]}
        for index, spec in enumerate(sd.query_devices())
        if hosts[spec["hostapi"]]["name"] == "Windows WASAPI" and spec["max_input_channels"] > 0
    ]


def choose_microphone(sd, selector):
    inputs = microphone_devices(sd)
    if selector is None:
        matches = [entry for entry in inputs if entry["default"]]
    else:
        matches = [entry for entry in inputs if selector in (str(entry["index"]), entry["name"])]
        if not matches and selector.startswith("{"):
            # Older Sense Now profiles stored the exact MMDevice endpoint ID.
            import soundcard as sc
            legacy = [mic.name for mic in sc.all_microphones(include_loopback=False) if mic.id == selector]
            matches = [entry for entry in inputs if entry["name"] in legacy]
    if len(matches) != 1:
        raise ValueError("select one WASAPI microphone by its PortAudio index or exact device name")
    return matches[0]


def record_microphone(out_dir, duration, continuous, selector):
    from math import gcd
    from queue import Empty, Full, Queue
    import numpy as np
    from scipy.signal import resample_poly
    import sounddevice as sd

    device = choose_microphone(sd, selector)
    native_rate = device["nativeSampleRate"]
    channels = min(device["maxChannels"], 2)
    native_limit = round(max(0.1, duration) * native_rate) if duration is not None else None
    if native_limit is None and not continuous:
        native_limit = SEGMENT_SEC * native_rate
    pending = Queue(maxsize=256)
    failure = None
    first_adc_offset = None

    def callback(data, _frames, clock, status):
        nonlocal failure, first_adc_offset
        if status.input_overflow or status.input_underflow:
            failure = "PortAudio reported an input discontinuity"
            raise sd.CallbackAbort
        if first_adc_offset is None:
            first_adc_offset = clock.inputBufferAdcTime - clock.currentTime
        try:
            pending.put_nowait(data.copy())
        except Full:
            failure = "microphone callback queue overflow"
            raise sd.CallbackAbort

    processed = 0
    segment_start = 0
    parts = []
    index = 0
    out_dir.mkdir(parents=True, exist_ok=True)
    factor = gcd(native_rate, SAMPLE_RATE)
    wall_start = time.time()
    mono_start = time.monotonic()

    def write_segment():
        nonlocal index, segment_start
        mono = np.concatenate(parts, axis=0).mean(axis=1)
        pcm = resample_poly(mono, SAMPLE_RATE // factor, native_rate // factor)
        pcm = (np.clip(pcm, -1, 1) * 32767).astype("<i2")
        name = f"seg_{index:05d}.wav"
        atomic_write_wav(out_dir / name, pcm.tobytes())
        start = segment_start / native_rate + (first_adc_offset or 0)
        end = start + len(pcm) / SAMPLE_RATE
        receipt = {"file": name, "sampleCount": len(pcm), "sampleRate": SAMPLE_RATE,
                   "nativeSampleRate": native_rate, "nativeChannels": channels, "nativeSampleCount": processed - segment_start,
                   "wallStart": wall_start + start, "wallEnd": wall_start + end,
                   "monotonicStart": mono_start + start, "monotonicEnd": mono_start + end,
                   "segmentIndex": index, "partial": processed - segment_start < SEGMENT_SEC * native_rate}
        (out_dir / (name + ".json")).write_text(json.dumps(receipt), encoding="utf-8")
        emit({"type": "segment", **receipt})
        index += 1
        parts.clear()
        segment_start = processed

    with sd.InputStream(device=device["index"], samplerate=native_rate, channels=channels,
                        dtype="float32", blocksize=0, latency="high",
                        extra_settings=sd.WasapiSettings(exclusive=False), callback=callback) as stream:
        emit({"type": "start", "backend": "sounddevice-wasapi", "device": device["name"],
              "deviceId": f"wasapi:{device['index']}:{device['name']}", "channel": "mic_input",
              "nativeSampleRate": native_rate, "channels": channels})
        last_data = time.monotonic()
        while not failure and not _stop and (native_limit is None or processed < native_limit):
            try:
                block = pending.get(timeout=1)
            except Empty:
                if not stream.active or time.monotonic() - last_data > 3:
                    failure = "microphone stream ended or delivered no frames"
                continue
            last_data = time.monotonic()
            offset = 0
            while offset < len(block) and (native_limit is None or processed < native_limit):
                take = min(len(block) - offset, SEGMENT_SEC * native_rate - (processed - segment_start))
                if native_limit is not None:
                    take = min(take, native_limit - processed)
                parts.append(block[offset:offset + take])
                processed += take
                offset += take
                if processed - segment_start == SEGMENT_SEC * native_rate:
                    write_segment()

    if failure:
        emit({"type": "error", "reason": "data_discontinuity", "detail": failure})
        emit({"type": "stop", "ok": False, "segments": index, "flushed": False})
        return 3
    if parts:
        write_segment()
    emit({"type": "stop", "ok": bool(index), "segments": index, "flushed": bool(index)})
    return 0 if index else 3


def record_soundcard(out_dir: Path, duration_sec: float | None, continuous: bool,
                     device: str | None = None) -> int:
    global _stop, _partial, _out_dir, _seg_idx, _mono_start, _wall_seg_start
    import soundcard as sc  # type: ignore

    _out_dir = out_dir
    out_dir.mkdir(parents=True, exist_ok=True)
    speaker = sc.get_speaker(id=device) if device else sc.default_speaker()
    if sys.platform == "win32":
        endpoint = next((mic for mic in sc.all_microphones(include_loopback=True)
                         if mic.isloopback and mic.id == speaker.id), None)
    else:
        endpoint = sc.get_microphone(id=str(speaker.name), include_loopback=True)
    if endpoint is None:
        raise ValueError("render endpoint has no WASAPI loopback input")
    channel = "system_mix"
    emit({"type": "start", "backend": "soundcard", "device": str(endpoint.name)[:120],
          "deviceId": str(endpoint.id), "channel": channel, "continuous": continuous})

    wall_start = time.time()
    end_at = None if (continuous and duration_sec is None) else (
        None if duration_sec is None else wall_start + max(0.1, duration_sec)
    )
    # continuous without duration → run until signal
    if continuous and duration_sec is None:
        end_at = None
    elif not continuous and duration_sec is None:
        end_at = wall_start + SEGMENT_SEC

    retries = 0
    block = max(1, int(SAMPLE_RATE * BLOCK_SEC))
    target = SAMPLE_RATE * SEGMENT_SEC

    try:
        with endpoint.recorder(samplerate=SAMPLE_RATE, channels=CHANNELS) as rec:
            _mono_start = time.monotonic()
            _wall_seg_start = time.time()
            _partial = []
            while not _stop:
                if end_at is not None and time.time() >= end_at:
                    break
                try:
                    data = rec.record(numframes=block)
                except Exception as exc:  # noqa: BLE001
                    retries += 1
                    emit({
                        "type": "error",
                        "reason": "device_invalidated",
                        "detail": str(exc)[:300],
                        "recoverable": retries < MAX_DEVICE_RETRIES,
                        "retry": retries,
                    })
                    if retries >= MAX_DEVICE_RETRIES:
                        flush_partial()
                        return 3
                    time.sleep(0.2)
                    continue
                for x in data.reshape(-1):
                    v = int(max(-1.0, min(1.0, float(x))) * 32767)
                    _partial.append(v)
                if len(_partial) >= target:
                    pcm = array.array("h", _partial[:target])
                    rest = _partial[target:]
                    raw = pcm.tobytes()
                    n = len(pcm)
                    name = f"seg_{_seg_idx:05d}.wav"
                    path = out_dir / name
                    wall_end = time.time()
                    mono_end = time.monotonic()
                    atomic_write_wav(path, raw)
                    sidecar = {
                        "file": name,
                        "sampleCount": n,
                        "sampleRate": SAMPLE_RATE,
                        "wallStart": _wall_seg_start,
                        "wallEnd": wall_end,
                        "monotonicStart": _mono_start,
                        "monotonicEnd": mono_end,
                        "segmentIndex": _seg_idx,
                        "partial": False,
                    }
                    (out_dir / f"{name}.json").write_text(
                        json.dumps(sidecar, ensure_ascii=False), encoding="utf-8"
                    )
                    emit({"type": "segment", **sidecar})
                    _seg_idx += 1
                    _partial = rest
                    _mono_start = time.monotonic()
                    _wall_seg_start = time.time()
                if not continuous and end_at is None:
                    break
    finally:
        flush_partial()
        emit({
            "type": "stop",
            "ok": True,
            "segments": _seg_idx,
            "flushed": True,
        })
    return 0


def main() -> int:
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8")  # type: ignore[attr-defined]
        except Exception:  # noqa: BLE001
            pass

    parser = argparse.ArgumentParser(description="WASAPI loopback recorder (optional)")
    parser.add_argument("--check", action="store_true", help="probe backends only")
    parser.add_argument("--out", type=str, default="", help="output directory for segments")
    parser.add_argument("--duration", type=float, default=None, help="seconds to record")
    parser.add_argument("--device", default=None, help="render endpoint ID/name or WASAPI microphone index/name")
    parser.add_argument("--mic-input", action="store_true", help="record a microphone endpoint instead of loopback")
    parser.add_argument(
        "--continuous",
        action="store_true",
        help="keep recording segments until signal/duration",
    )
    args = parser.parse_args()

    if args.check:
        info = check_deps(args.mic_input)
        emit({"type": "check", **info})
        return 0 if info.get("ok") else 2

    info = check_deps(args.mic_input)
    if not info.get("ok"):
        emit({"type": "error", **info})
        return 2

    if not args.out:
        fail("--out required when recording")

    signal.signal(signal.SIGINT, _on_signal)
    signal.signal(signal.SIGTERM, _on_signal)
    threading.Thread(target=_control_stdin, daemon=True).start()

    out_dir = Path(args.out)
    try:
        if args.mic_input:
            return record_microphone(out_dir, args.duration, args.continuous, args.device)
        if "soundcard" in info.get("backends", []):
            return record_soundcard(out_dir, args.duration, args.continuous, args.device)
        fail("no implemented backend available at runtime")
    except Exception as exc:  # noqa: BLE001
        emit({
            "type": "error",
            "ok": False,
            "reason": "device_invalidated",
            "detail": str(exc)[:500],
            "recoverable": True,
        })
        return 3
    return 0


if __name__ == "__main__":
    sys.exit(main() or 0)
