"""Run Step 2 with the real Core HTTP app and two temporary SQLite databases."""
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


def accept(root, db):
    import uvicorn
    from cognitive_memory.api.app import create_app
    from cognitive_memory.claims.store import ClaimStore
    from cognitive_memory.core.service import MemoryService
    from cognitive_memory.evidence.object_store import EvidenceObjectStore
    from cognitive_memory.events.bus import EventBus
    from cognitive_memory.identity.grants import issue_grant, register_agent

    bank = "step2-test"
    actor = "step2-plugin"
    app = create_app(MemoryService(db, EventBus()), access_token="synthetic-step2-node-token")
    register_agent(db, agent_id=actor)
    token = issue_grant(db, actor, banks=[bank], permissions=["memory.read", "memory.write"])["agent_token"]
    claims = ClaimStore(db)
    known = claims.propose_from_text("主人喜欢听夜航星", bank_id=bank, scope={"scope": "capture/phase-d"})
    control = claims.propose_from_text("Mnemosyne retrieval latency is 0.445 ms.", bank_id=bank, scope={"scope": "capture/phase-d"})
    assert known["persisted"] and control["persisted"]
    evidence = EvidenceObjectStore(db).create(
        source_type="test_fixture", source_ref="fixture:explicit-pretest-verification", bank_id=bank,
        producer="test", root_source_id="fixture:pretest", validation_state="valid", provenance_status="complete",
        chain=[{"step": "synthetic_fixture", "ref": "fixture:pretest"}],
    )["evidence"]["id"]
    verified = claims.submit_verified(known["claim_id"], evidence_refs=[evidence], actor="fixture-reviewer")
    assert verified["ok"], verified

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
                     "SN_ACCEPT_DIR": str(root), "SN_ACCEPT_URL": f"http://127.0.0.1:{port}", "SN_ACCEPT_TOKEN": token},
                capture_output=True, text=True, encoding="utf-8", timeout=120,
            )
            if result.returncode:
                raise RuntimeError(result.stdout + result.stderr)
        finally:
            server.should_exit = True
            thread.join(10)

    report = json.loads(result.stdout)
    with db.exclusive() as conn:
        observations = [json.loads(conn.execute("SELECT metadata_json FROM observations WHERE id=?", (ref,)).fetchone()[0])
                        for ref in report["observationIds"]]
        evidence_rows = [json.loads(conn.execute("SELECT metadata_json FROM evidences WHERE id=?", (ref,)).fetchone()[0])
                         for ref in report["evidenceIds"]]
        captures = conn.execute("SELECT COUNT(*) FROM cognition_runs WHERE id GLOB 'sn_*'").fetchone()[0]
    assert captures == 1 and len(observations) == len(evidence_rows) == 1
    for row in observations + evidence_rows:
        assert row["origin_verified"] is False
        assert row["reported_provenance"]["sensenow_packet"]["epistemic_flags"]["claim_confidence_delta"] == 0
    assert claim_snapshot() == baseline
    assert next(row for row in baseline if row["id"] == control["claim_id"])["verification_status"] == "unverified"
    print(json.dumps({**report, "coreCaptures": captures, "observationsStillUnverified": len(observations),
                      "evidenceStillUnverified": len(evidence_rows), "coreClaimsByteIdentical": len(baseline),
                      "controlClaimVerification": "unverified"}))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--core", type=Path, required=True, help="Mnemosyne Core checkout with the Phase D routes")
    args = parser.parse_args()
    sys.dont_write_bytecode = True
    sys.path.insert(0, str(args.core.resolve() / "service" / "src"))
    from cognitive_memory.storage.db import Database

    with tempfile.TemporaryDirectory(prefix="sensenow-step2-accept-") as directory:
        root = Path(directory)
        with closing(Database(root / "isolated-core.sqlite")) as db:
            accept(root, db)
