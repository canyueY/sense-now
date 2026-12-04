"""RapidOCR single-request and bounded NDJSON worker protocols."""
import argparse
import base64
from contextlib import redirect_stdout
from functools import lru_cache
import hashlib
import importlib.metadata
import io
import json
from pathlib import Path
import sys
import time

MAX_IMAGE_BYTES = 4 * 1024 * 1024
MAX_REQUEST = (MAX_IMAGE_BYTES * 4 // 3) + 8192


@lru_cache(maxsize=1)
def backend():
    import rapidocr_onnxruntime
    from rapidocr_onnxruntime import RapidOCR

    engine = RapidOCR(intra_op_num_threads=2, inter_op_num_threads=2)
    models = Path(rapidocr_onnxruntime.__file__).parent / "models"
    hashes = {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in models.glob("*.onnx")}
    return engine, {"provider": "rapidocr-onnxruntime",
                    "version": importlib.metadata.version("rapidocr-onnxruntime"),
                    "model_hashes": hashes, "confidence_calibrated": False}


def analyze(request):
    from PIL import Image
    import numpy as np

    if request.get("imagePath"):
        with Path(request["imagePath"]).open("rb") as source:
            data = source.read(MAX_IMAGE_BYTES + 1)
    elif request.get("imageBase64"):
        data = base64.b64decode(request["imageBase64"], validate=True)
    else:
        raise ValueError("imagePath or imageBase64 required")
    if len(data) > MAX_IMAGE_BYTES:
        raise ValueError("OCR image exceeds byte budget")
    with Image.open(io.BytesIO(data)) as source:
        if source.width * source.height > 16777216:
            raise ValueError("OCR image exceeds pixel budget")
        image = np.asarray(source.convert("RGB"))[:, :, ::-1].copy()
    with redirect_stdout(sys.stderr):
        engine, recognizer = backend()
        tick = time.perf_counter()
        rows, _ = engine(image)
        elapsed = (time.perf_counter() - tick) * 1000
    regions = []
    for box, text, score in (rows or [])[:256]:
        xs, ys = [p[0] for p in box], [p[1] for p in box]
        regions.append({"text": text[:8000], "x": float(min(xs)), "y": float(min(ys)),
                        "width": float(max(xs) - min(xs)), "height": float(max(ys) - min(ys)),
                        "engineScore": float(score), "confidence": None})
    return {"regions": regions, "input_sha256": hashlib.sha256(data).hexdigest(),
            "recognizer": recognizer, "inferenceMs": round(elapsed, 2)}


def main():
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser()
    parser.add_argument("--worker", action="store_true")
    args = parser.parse_args()
    if not args.worker:
        result = analyze(json.loads(sys.stdin.read(MAX_REQUEST + 1)))
        print(json.dumps(result, ensure_ascii=False, allow_nan=False))
        return
    while line := sys.stdin.readline(MAX_REQUEST + 1):
        if len(line) > MAX_REQUEST:
            raise ValueError("OCR request exceeds protocol budget")
        request = None
        try:
            request = json.loads(line)
            result = analyze(request)
            encoded = json.dumps({"id": request["id"], "result": result}, ensure_ascii=False, allow_nan=False)
        except (ValueError, TypeError, KeyError, OSError, RuntimeError, ImportError) as exc:
            encoded = json.dumps({"id": request.get("id") if isinstance(request, dict) else None,
                                  "error": type(exc).__name__})
        print(encoded, flush=True)


if __name__ == "__main__":
    main()
