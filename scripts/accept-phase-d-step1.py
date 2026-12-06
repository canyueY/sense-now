"""Run the Phase D plugin against the supplied Core source and a temporary SQLite Bank."""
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
    from fastapi import Request
    from cognitive_memory.api.app import create_app
    from cognitive_memory.claims.store import ClaimStore
    from cognitive_memory.core.service import MemoryService
    from cognitive_memory.evidence.derivation import DerivationStore
    from cognitive_memory.events.bus import EventBus
    from cognitive_memory.identity.grants import issue_grant, register_agent

    bank = "phase-d-test"
    app = create_app(MemoryService(db, EventBus()), access_token="fixture-node-token")
    derivations = DerivationStore(db)
    tokens = {}
    for actor, allowed_bank in (("phase-d-plugin", bank), ("other-plugin", "other-bank")):
        register_agent(db, agent_id=actor)
        tokens[actor] = issue_grant(db, actor, banks=[allowed_bank],
                                    permissions=["memory.read", "memory.write"])["agent_token"]
    claim_store = ClaimStore(db)
    claim = claim_store.propose_from_text("Mnemosyne fixture latency is 0.445 ms.", bank_id=bank,
                                         scope={"scope": "capture/phase-d"})
    assert claim["persisted"], claim
    claim_id = claim["claim_id"]

    def claim_state():
        with db.exclusive() as conn:
            return dict(conn.execute("SELECT * FROM claims WHERE id=?", (claim_id,)).fetchone())

    before = claim_state()
    cards = []

    @app.post("/test/derived-cards")
    async def seed_cards(request: Request):
        source = (await request.body()).decode()
        for i in range(2):
            cards.append(derivations.register(artifact_kind="card", bank_id=bank, derived_id=f"fixture-card-{i}",
                                               processor_version="test", dependencies=[{"id": source, "revision": "1"}]))
        return {"ok": True}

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
                     "SN_ACCEPT_DIR": str(root), "SN_ACCEPT_URL": f"http://127.0.0.1:{port}",
                     "SN_ACCEPT_TOKEN": tokens["phase-d-plugin"], "SN_ACCEPT_OTHER_TOKEN": tokens["other-plugin"]},
                capture_output=True, text=True, encoding="utf-8", timeout=60,
            )
            if result.returncode:
                raise RuntimeError(result.stdout + result.stderr)
        finally:
            server.should_exit = True
            thread.join(10)

    receipt = json.loads(result.stdout)
    root_id = receipt["root"]
    with db.exclusive() as conn:
        rows = conn.execute("SELECT validation_state,metadata_json FROM evidences WHERE bank_id=? AND root_source_id=?",
                            (bank, root_id)).fetchall()
        runs = [json.loads(conn.execute("SELECT body_json FROM cognition_runs WHERE id=?", (run_id,)).fetchone()[0])
                for run_id in receipt["runs"]]
        episode = json.loads(conn.execute("SELECT body_json FROM cognition_runs WHERE id=?",
                                          (receipt["policyEpisode"],)).fetchone()[0])
    assert len(rows) == 8 and all(row["validation_state"] == "revoked" for row in rows)
    evidence = [json.loads(row["metadata_json"]) for row in rows]
    assert all(row["origin_verified"] is False for row in evidence)
    packets = [row["reported_provenance"]["sensenow_packet"] for row in evidence]
    for packet in packets:
        assert packet["source_context"]["media_sha256"] == receipt["mediaSha256"]
        assert packet["root_source_id"] == root_id
        assert packet["epistemic_flags"] == {"source_artifact_verified": True, "origin_verified": False,
                                             "claim_confidence_delta": 0, "status": "NeedsReview"}
    boxes = [row["bbox"] for packet in packets for row in packet["modalities"] if row["modality"] == "frame_text"]
    timings = [(row["t_start_ms"], row["t_end_ms"]) for packet in packets for row in packet["modalities"]
               if row["modality"] == "speech_asr"]
    assert boxes == [[1, 2, 6, 8], [1, 2, 6, 8]]
    assert sorted(timings) == [(100, 800), (4100, 4800)]
    assert all(run["status"] == "STALE" for run in runs)
    assert len(cards) == 2 and all(derivations.get(card["derived_id"])["freshness"] == "stale" for card in cards)
    assert claim_state() == before and before["verification_status"] == "unverified"
    assert episode["auto_verified"] is False and episode["knowledge_activated"] is False
    print(json.dumps({**receipt, "staleCards": 2, "claimUnchanged": True, "nativeBboxes": boxes,
                      "nativeAsrRangesMs": sorted(timings), "outboundSecretRedacted": True}))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--core", type=Path, required=True, help="Mnemosyne Core checkout with the Phase D routes")
    args = parser.parse_args()
    sys.dont_write_bytecode = True
    sys.path.insert(0, str(args.core.resolve() / "service" / "src"))
    from cognitive_memory.storage.db import Database

    with tempfile.TemporaryDirectory(prefix="sensenow-phase-d-accept-") as directory:
        root = Path(directory)
        with closing(Database(root / "acceptance.sqlite")) as bank_db:
            accept(root, bank_db)
