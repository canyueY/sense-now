"""Exercise Step 3 with an isolated Core, a synthetic video, and no display or audio output."""
import argparse
from contextlib import closing
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import threading
import time


def accept(root, report_dir, db):
    import uvicorn
    from cognitive_memory.api.app import create_app
    from cognitive_memory.claims.store import ClaimStore
    from cognitive_memory.core.service import MemoryService
    from cognitive_memory.events.bus import EventBus
    from cognitive_memory.identity.grants import issue_grant, register_agent

    bank = "step3-test"
    actor = "step3-plugin"
    app = create_app(MemoryService(db, EventBus()), access_token="synthetic-step3-token")
    register_agent(db, agent_id=actor)
    token = issue_grant(db, actor, banks=[bank], permissions=["memory.read", "memory.write"])["agent_token"]
    control = ClaimStore(db).propose_from_text("Fixture control claim remains unverified.", bank_id=bank)
    assert control["persisted"]

    def claim_snapshot():
        with db.exclusive() as conn:
            return [dict(row) for row in conn.execute("SELECT * FROM claims ORDER BY id")]

    baseline = claim_snapshot()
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
            assert server.started, "Core did not start"
            result = subprocess.run(
                ["node", str(Path(__file__).with_suffix(".mjs"))], cwd=root,
                env={**os.environ, "TEMP": str(root), "TMP": str(root), "DSH_SEE_NO_WINDOW": "1",
                     "SN_ACCEPT_DIR": str(root), "SN_ACCEPT_URL": f"http://127.0.0.1:{port}", "SN_ACCEPT_TOKEN": token,
                     "SN_REPORT_DIR": str(report_dir)},
                capture_output=True, text=True, encoding="utf-8", timeout=120,
            )
            if result.returncode:
                raise RuntimeError(result.stdout + result.stderr)
        finally:
            server.should_exit = True
            thread.join(10)

    report = json.loads(result.stdout)
    with db.exclusive() as conn:
        episodes = [json.loads(conn.execute("SELECT body_json FROM cognition_runs WHERE id=?", (row["policyEpisodeId"],)).fetchone()[0])
                    for row in report["events"]]
        receipt = json.loads(conn.execute("SELECT body_json FROM cognition_runs WHERE id=?", (report["evidenceRunId"],)).fetchone()[0])
    expected = ["EVOLVE", "PROPOSAL_APPROVE", "RULE_REVERT", "RULE_REVERT", "TAINT_CLEANUP", "VERSION_ROLLBACK"]
    assert [episode["event_type"] for episode in episodes] == expected
    assert all(episode["auto_verified"] is False and episode["knowledge_activated"] is False for episode in episodes)
    assert receipt["status"] == "STALE" and receipt["revoked"]
    assert claim_snapshot() == baseline and baseline[0]["verification_status"] == "unverified"
    print(json.dumps({**report, "corePolicyEpisodes": len(episodes), "coreClaimUnchanged": True, "captureStatus": "STALE"}))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--core", type=Path, required=True)
    parser.add_argument("--output-dir", type=Path, required=True, help="Directory for retained Markdown and JSON reports")
    args = parser.parse_args()
    sys.dont_write_bytecode = True
    sys.path.insert(0, str(args.core.resolve() / "service" / "src"))
    from cognitive_memory.storage.db import Database

    with tempfile.TemporaryDirectory(prefix="sensenow-step3-accept-") as directory:
        root = Path(directory)
        with closing(Database(root / "isolated-core.sqlite")) as db:
            accept(root, args.output_dir.resolve(), db)
