"""End-to-end Phase E (E4) acceptance script against real local videos and an isolated Mnemosyne Core SQLite Bank."""
import argparse
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import threading
import time


DEFAULT_CORE_SRC = r"d:\HuaweiMoveData\Users\残月Y\Desktop\桌宠\dsh-mnemosyne\service\src"
DEFAULT_V3 = r"D:\HuaweiMoveData\Users\残月Y\Desktop\视频内容及素材\已发布\SenseNow_发布视频_V3_流畅转场透明字幕.mp4"
DEFAULT_PV = r"D:\HuaweiMoveData\Users\残月Y\Desktop\视频内容及素材\已发布\让AI组团用Blender+AE做了支终末地风格PV！EndfieldHUD功能影像 -「群像：模块预联」.mp4"


def file_sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def extract_offscreen(video_path: Path, out_dir: Path, tag: str, duration_sec: int, width: int = 160, height: int = 90, fps: int = 2):
    raw_rgb = out_dir / f"{tag}.rgb"
    wav_path = out_dir / f"{tag}.wav"
    subprocess.run(
        [
            "ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
            "-i", str(video_path), "-t", str(duration_sec),
            "-vf", f"fps={fps},scale={width}:{height}", "-pix_fmt", "rgb24", "-f", "rawvideo", str(raw_rgb),
        ],
        check=True,
    )
    subprocess.run(
        [
            "ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
            "-i", str(video_path), "-t", str(duration_sec),
            "-vn", "-ac", "1", "-ar", "8000", "-c:a", "pcm_s16le", str(wav_path),
        ],
        check=True,
    )
    return {
        "videoPath": str(video_path),
        "sha256": file_sha256(video_path),
        "rawRgbPath": str(raw_rgb),
        "wavPath": str(wav_path),
        "width": width,
        "height": height,
        "fps": fps,
        "excerptSec": duration_sec,
    }


def accept(root: Path, db, v3_path: Path, pv_path: Path):
    import uvicorn
    from cognitive_memory.api.app import create_app
    from cognitive_memory.claims.store import ClaimStore
    from cognitive_memory.core.service import MemoryService
    from cognitive_memory.events.bus import EventBus
    from cognitive_memory.identity.grants import issue_grant, register_agent

    fixtures = {
        "v3": extract_offscreen(v3_path, root, "v3", duration_sec=60, width=160, height=90, fps=2),
        "pv": extract_offscreen(pv_path, root, "pv", duration_sec=60, width=160, height=90, fps=2),
    }
    fixture_file = root / "fixtures.json"
    fixture_file.write_text(json.dumps(fixtures, ensure_ascii=False), encoding="utf-8")

    bank = "phase-e-test"
    app = create_app(MemoryService(db, EventBus()), access_token="phase-e-node-token")
    register_agent(db, agent_id="phase-e-plugin")
    token = issue_grant(db, "phase-e-plugin", banks=[bank], permissions=["memory.read", "memory.write"])["agent_token"]
    claim_store = ClaimStore(db)
    seeded = claim_store.propose_from_text("EndfieldHUD PV contains modular UI transitions.", bank_id=bank, scope={"scope": "capture/phase-e"})
    assert seeded["persisted"], seeded
    seeded_claim_id = seeded["claim_id"]

    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
        server = uvicorn.Server(uvicorn.Config(app, log_level="warning"))
        thread = threading.Thread(target=server.run, kwargs={"sockets": [listener]}, daemon=True)
        thread.start()
        try:
            for _ in range(200):
                if server.started or not thread.is_alive():
                    break
                time.sleep(0.05)
            assert server.started, "Isolated Core did not start"
            result = subprocess.run(
                ["node", str(Path(__file__).with_suffix(".mjs"))],
                cwd=root,
                env={
                    **os.environ,
                    "TEMP": str(root),
                    "TMP": str(root),
                    "DSH_SEE_NO_WINDOW": "1",
                    "SN_ACCEPT_DIR": str(root),
                    "SN_ACCEPT_URL": f"http://127.0.0.1:{port}",
                    "SN_ACCEPT_TOKEN": token,
                    "SN_PHASE_E_FIXTURES": str(fixture_file),
                },
                capture_output=True,
                text=True,
                encoding="utf-8",
                timeout=120,
            )
            if result.returncode:
                raise RuntimeError(result.stdout + result.stderr)
        finally:
            server.should_exit = True
            thread.join(10)

    report = json.loads(result.stdout)
    gov = report["coreGovernance"]
    with db.exclusive() as conn:
        ev_rows = conn.execute(
            "SELECT validation_state, metadata_json FROM evidences WHERE bank_id=? AND root_source_id=?",
            (bank, gov["rootSourceId"]),
        ).fetchall()
        claim_row = conn.execute("SELECT verification_status, lifecycle FROM claims WHERE id=?", (seeded_claim_id,)).fetchone()
        run_row = conn.execute("SELECT body_json FROM cognition_runs WHERE id=?", (gov["runId"],)).fetchone()

    assert len(ev_rows) == 1 and ev_rows[0]["validation_state"] == "revoked"
    assert json.loads(ev_rows[0]["metadata_json"])["origin_verified"] is False
    assert claim_row["verification_status"] == "unverified"
    run_body = json.loads(run_row["body_json"])
    assert run_body["status"] == "STALE" and run_body["revoked"] is True

    report["coreSqlAudit"] = {
        "evidenceRevoked": True,
        "originVerified": False,
        "claimVerificationStatus": claim_row["verification_status"],
        "runStatus": run_body["status"],
    }
    return report


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--core-src", default=DEFAULT_CORE_SRC)
    parser.add_argument("--v3-video", default=DEFAULT_V3)
    parser.add_argument("--pv-video", default=DEFAULT_PV)
    parser.add_argument("--out-json", default=None)
    args = parser.parse_args()

    sys.path.insert(0, args.core_src)
    from cognitive_memory.storage.db import Database

    with tempfile.TemporaryDirectory(prefix="sensenow-phase-e-accept-") as tmp:
        root = Path(tmp)
        with closing(Database(root / "phase-e-isolated.db")) as db:
            report = accept(root, db, Path(args.v3_video), Path(args.pv_video))

    output = json.dumps(report, ensure_ascii=False, indent=2)
    if args.out_json:
        out_path = Path(args.out_json)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(output, encoding="utf-8")
    print(output)


if __name__ == "__main__":
    main()
