"""Run the V3 Phase D experiment on local media, with a temporary Core and no playback."""
import argparse
from contextlib import closing
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import socket
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unicodedata

V3_SHA = "47bd14c3f76296a9c5634d3ecc6308d1c004c62ce313cb6dfd36fa3db4a6e891"
SRT_SHA = "13b62180a2027266a3078a601a9bf9b2278c0b8dbdaaaf4b2fa148ca53b3baaa"
FROZEN_PLAN_SHA = "06500667695675a788b6490884c464bc21b19c4059224bcce4b6c761f8186c14"
ARCHIVED_TRAINING_SHA = "87dae55ecf9a003b052ad60826bd347a0f2bbddfba05cbaf0725cf7979f15202"
SPLIT = 225500
END = 451000
TERMS = {"Mnemosyne": "尼莫西尼", "Sense Now": "sense no", "时间轴索引": "时间轴所引", "语音识别": "语应识别",
         "OCR": "欧西尔", "B站": "逼站", "字幕变化检测": "字幕变化检侧", "字幕": "字慕", "SRT": "S R T"}
EXTRA_TERMS = ["evidenceId", "revision", "GitHub", "CDN", "ASR", "Agent", "说话人分析"]
HIGH_VALUE = [[233920, 247080], [259360, 268360], [286200, 299220], [309200, 316040], [334280, 352160], [352480, 363540]]


def digest(path):
    with path.open("rb") as handle:
        from hashlib import file_digest
        return file_digest(handle, "sha256").hexdigest()


def hash_path(path):
    if sys.version_info >= (3, 11):
        return digest(path)
    h = sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1048576), b""):
            h.update(chunk)
    return h.hexdigest()


def save(path, obj):
    path.write_text(json.dumps(obj, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def run(args, **kwargs):
    return subprocess.run(args, check=True, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0), **kwargs)


def normalize(text):
    return "".join(ch for ch in unicodedata.normalize("NFKC", text).casefold() if ch.isalnum())


def cues(path):
    def ms(value):
        h, minute, s, millis = map(int, re.split(r"[:,]", value))
        return ((h * 60 + minute) * 60 + s) * 1000 + millis

    rows = []
    for block in re.split(r"\n\s*\n", path.read_text(encoding="utf-8-sig").strip()):
        _, times, *text = block.splitlines()
        start, end = times.split(" --> ")
        rows.append({"startMs": ms(start), "endMs": ms(end), "text": " ".join(text)})
    return rows


def freeze(args, out):
    hashes = {label: hash_path(path) for label, path in
              [("video", args.video), ("srt", args.srt), ("whisperModel", args.model / "model.bin")]}
    if hashes["video"] != V3_SHA or hashes["srt"] != SRT_SHA:
        raise ValueError(f"V3 input hash mismatch: {hashes}")
    if args.frozen_plan:
        if hash_path(args.frozen_plan) != FROZEN_PLAN_SHA:
            raise ValueError("unexpected frozen V3 plan")
        plan = json.loads(args.frozen_plan.read_text(encoding="utf-8"))
        if plan["hashes"] != hashes:
            raise ValueError("frozen recognizer or source hashes differ")
        frozen = out / "frozen-plan.json"
        shutil.copyfile(args.frozen_plan, frozen)
        archived = args.frozen_plan.with_name("pass1-v1-train.json")
        if hash_path(archived) != ARCHIVED_TRAINING_SHA:
            raise ValueError("unexpected archived training-only transcript")
        prior = json.loads(archived.read_text(encoding="utf-8"))
        assert prior["intervalMs"] == [0, SPLIT] and prior["policyPrompt"] == ""
        alias_anchor = next(u for c in prior["audio"] for u in c["utterances"]
                            if u["startMs"] < 126080 and u["endMs"] > 121440 and re.search(r"三次[闹鬧]的", u["text"]))
        reviewed_alias = re.search(r"三次[闹鬧](?=的)", alias_anchor["text"]).group()
        plan.update(video=str(args.video), srt=str(args.srt), model=str(args.model),
                    archivedTrainingFeedback={"alias": reviewed_alias, "startMs": alias_anchor["startMs"],
                                              "endMs": alias_anchor["endMs"], "sha256": ARCHIVED_TRAINING_SHA})
        manifest = out / "resolved-plan.json"
        save(manifest, plan)
        return plan, manifest
    subs = cues(args.srt)
    corrections = []
    for term, raw in TERMS.items():
        match = next(row for row in subs if row["endMs"] <= SPLIT and normalize(term) in normalize(row["text"]))
        corrections.append({"term": term, "simulatedRaw": raw, "referenceStartMs": match["startMs"], "referenceEndMs": match["endMs"]})
    plan = {"schema": "sensenow.phase-d.step4.v3", "hashes": hashes, "video": str(args.video),
            "srt": str(args.srt), "model": str(args.model), "splitMs": SPLIT, "endMs": END,
            "frameRate": 2, "frameSize": [640, 360], "ocrIntervalMs": 2000,
            "redundancy": {"thumbnail": [64, 36], "meanAbsoluteDifferenceMax": 3, "changedAt16FractionMax": 0.03,
                           "openingMs": [0, 4560], "outroMs": [429820, END]},
            "referenceHighValueWindowsMs": HIGH_VALUE, "trainingCorrections": corrections,
            "scoreTerms": [*TERMS, *EXTRA_TERMS], "subtitleCues": subs}
    manifest = out / "frozen-plan.json"
    save(manifest, plan)
    return plan, manifest


def decode(args, root, plan):
    from PIL import Image
    import numpy as np

    width, height = plan["frameSize"]
    length = width * height * 3
    target = root / "frames"
    target.mkdir()
    frames = []
    last = None
    cmd = ["ffmpeg", "-nostdin", "-v", "error", "-threads", "2", "-i", str(args.video), "-map", "0:v:0",
           "-vf", f"fps=2,scale={width}:{height}:flags=area", "-threads", "1", "-pix_fmt", "rgb24",
           "-an", "-f", "rawvideo", "pipe:1"]
    with subprocess.Popen(cmd, stdout=subprocess.PIPE, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)) as decoder:
        for i in range(END // 500):
            data = decoder.stdout.read(length)
            if len(data) != length:
                raise RuntimeError(f"short frame at {i}")
            image = Image.frombytes("RGB", (width, height), data)
            thumbnail = np.asarray(image.convert("L").resize((64, 36), Image.Resampling.BOX)).astype("int16")
            # Do not compare across the train/test boundary.
            delta = np.abs(thumbnail - last) if last is not None and i * 500 != SPLIT else None
            last = thumbnail
            mean = float(delta.mean()) if delta is not None else None
            fraction = float((delta >= 16).mean()) if delta is not None else None
            repeat = mean is not None and mean <= 3 and fraction <= 0.03
            file = target / f"{i:04}.png"
            image.save(file, compress_level=2)
            frames.append({"i": i, "timestampMs": i * 500, "png": str(file), "sha256": hash_path(file),
                           "visualRepeat": repeat, "meanDelta": mean, "changedFraction": fraction})
        if decoder.stdout.read(1) or decoder.wait():
            raise RuntimeError("unexpected frame count or FFmpeg failure")
    audio = []
    for start, end in ((0, SPLIT), (SPLIT, END)):
        for at in range(start, end, 25000):
            stop = min(at + 25000, end)
            path = root / f"audio-{at}.wav"
            run(["ffmpeg", "-nostdin", "-v", "error", "-ss", f"{at / 1000:.3f}", "-i", str(args.video),
                 "-t", f"{(stop - at) / 1000:.3f}", "-map", "0:a:0", "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", str(path)])
            audio.append({"startMs": at, "endMs": stop, "path": str(path), "sha256": hash_path(path)})
    manifest = root / "inputs.json"
    save(manifest, {"frames": frames, "audio": audio})
    return manifest


def execute(args, out, root, db, manifest, plan_path):
    import uvicorn
    from cognitive_memory.api.app import create_app
    from cognitive_memory.claims.store import ClaimStore
    from cognitive_memory.core.service import MemoryService
    from cognitive_memory.events.bus import EventBus
    from cognitive_memory.identity.grants import issue_grant, register_agent

    bank = "step4-v3-test"
    actor = "step4-v3-plugin"
    app = create_app(MemoryService(db, EventBus()), access_token="isolated-phase-d-step4-node")
    register_agent(db, agent_id=actor)
    token = issue_grant(db, actor, banks=[bank], permissions=["memory.read", "memory.write"])["agent_token"]
    assert ClaimStore(db).propose_from_text("Phase D fixture control remains unverified.", bank_id=bank)["persisted"]

    def claims():
        with db.exclusive() as conn:
            return [dict(row) for row in conn.execute("SELECT * FROM claims ORDER BY id")]

    before = claims()
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        server = uvicorn.Server(uvicorn.Config(app, log_level="warning"))
        worker = threading.Thread(target=server.run, kwargs={"sockets": [listener]}, daemon=True)
        worker.start()
        try:
            for _ in range(200):
                if server.started or not worker.is_alive():
                    break
                time.sleep(0.05)
            assert server.started
            clean_env = {k: v for k, v in os.environ.items() if not k.startswith(("MNEMOSYNE_", "DSH_MEMORY_"))}
            node_log = out / "logs" / "step4-node.log"
            node_log.parent.mkdir(exist_ok=True)
            with node_log.open("wb") as log:
                completed = subprocess.run(["node", str(Path(__file__).with_suffix(".mjs"))], cwd=root, timeout=3600,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                    stdout=log, stderr=subprocess.STDOUT,
                    env={**clean_env, "TEMP": str(root), "TMP": str(root), "DSH_HOME": str(root / "dsh"), "DSH_SEE_NO_WINDOW": "1",
                     "HF_HUB_OFFLINE": "1", "TRANSFORMERS_OFFLINE": "1", "PYTHONDONTWRITEBYTECODE": "1",
                     "DSH_WHISPER_DEVICE": "cpu", "DSH_WHISPER_COMPUTE_TYPE": "int8",
                     "OMP_NUM_THREADS": "1", "MKL_NUM_THREADS": "1", "OPENBLAS_NUM_THREADS": "1", "MKL_CBWR": "COMPATIBLE",
                     "SN_ACCEPT_DIR": str(root), "SN_ACCEPT_OUT": str(out), "SN_PLAN": str(plan_path), "SN_INPUTS": str(manifest),
                     "SN_ACCEPT_URL": f"http://127.0.0.1:{listener.getsockname()[1]}", "SN_ACCEPT_TOKEN": token,
                     "SN_ASR_PYTHON": str(args.asr_python), "SN_OCR_PYTHON": sys.executable, "SN_ASR_WORKERS": str(args.asr_workers)})
        finally:
            server.should_exit = True
            worker.join(10)
    if not (out / "governance.json").is_file():
        completed.check_returncode()
    governance = json.loads((out / "governance.json").read_text(encoding="utf-8"))
    with db.exclusive() as conn:
        obs = [json.loads(row[0]) for row in conn.execute("SELECT metadata_json FROM observations WHERE producer='sense-now'")]
        ev = [json.loads(row[0]) for row in conn.execute("SELECT metadata_json FROM evidences WHERE producer='sense-now'")]
        episodes = [json.loads(row[0]) for row in conn.execute("SELECT body_json FROM cognition_runs WHERE id GLOB 'snevo_*'")]
        states = [json.loads(row[0])["status"] for row in conn.execute("SELECT body_json FROM cognition_runs WHERE id GLOB 'sn_*'")]
    assert obs and len(obs) == len(ev) and all(row.get("origin_verified") is False for row in obs + ev)
    assert all(row["reported_provenance"]["sensenow_packet"]["epistemic_flags"]["claim_confidence_delta"] == 0 for row in ev)
    assert states and set(states) == {"STALE"} and claims() == before
    assert all(row["auto_verified"] is False and row["knowledge_activated"] is False for row in episodes)
    assert "TAINT_CLEANUP" in {row["event_type"] for row in episodes}
    assert len({row["source_ref"]["root_source_id"] for row in ev}) == 1
    save(out / "core-audit.json", {"observationCount": len(obs), "evidenceCount": len(ev), "rootCount": 1,
                                  "originVerified": 0, "claimConfidenceDelta": 0, "claimRowsUnchanged": len(before),
                                  "captureStates": states, "policyEpisodes": episodes})
    return completed.returncode


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    for flag in ("core", "video", "srt", "asr-python", "model", "output-dir"):
        cli.add_argument("--" + flag, type=lambda value: Path(value).resolve(), required=True)
    cli.add_argument("--asr-workers", type=int, choices=range(1, 7), default=4)
    cli.add_argument("--frozen-plan", type=lambda value: Path(value).resolve(), required=True)
    args = cli.parse_args()
    sys.dont_write_bytecode = True
    sys.path.insert(0, str(args.core / "service" / "src"))
    from cognitive_memory.storage.db import Database
    from phase_d_step4_metrics import score

    out = args.output_dir
    out.mkdir(parents=True, exist_ok=True)
    if (out / "governance.json").exists():
        raise FileExistsError("Use a fresh output directory for each run")
    plan, plan_path = freeze(args, out)
    print("V3 and reference hashes verified. Decoding the fixed 2 fps candidate set.", flush=True)
    with tempfile.TemporaryDirectory(prefix="sensenow-step4-v3-") as directory:
        root = Path(directory)
        inputs = decode(args, root, plan)
        print("901 source frames decoded. Starting the isolated Core and real recognizers.", flush=True)
        with closing(Database(root / "core.sqlite")) as db:
            acceptance_exit = execute(args, out, root, db, inputs, plan_path)
    paired = score(plan, out)
    plugin = Path(__file__).resolve().parents[1]
    hashes = {}
    for checkout in (plugin, args.core):
        head = run(["git", "-C", str(checkout), "rev-parse", "HEAD"], capture_output=True, text=True).stdout.strip()
        hashes["plugin" if checkout == plugin else "core"] = head
    core_src = args.core / "service" / "src"
    component_hashes = {str(Path(module.__file__).relative_to(core_src)): hash_path(Path(module.__file__))
                        for name, module in list(sys.modules.items()) if name.startswith("cognitive_memory.")
                        and getattr(module, "__file__", None) and Path(module.__file__).is_relative_to(core_src)}
    save(out / "provenance.json", {**hashes, "coreLoadedSourceSHA256": component_hashes,
                                   "runner": str(Path(__file__).resolve()),
                                   "inputs": {"video": str(args.video), "srt": str(args.srt), "model": str(args.model),
                                              "asrPython": str(args.asr_python), "ocrPython": sys.executable}})
    if acceptance_exit or not paired["qualityPassed"]:
        raise SystemExit(acceptance_exit or 1)


if __name__ == "__main__":
    main()
