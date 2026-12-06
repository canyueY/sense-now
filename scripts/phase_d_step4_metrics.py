"""Score frozen V3 outputs. Subtitles are used only here and to anchor simulated feedback."""
import json
import unicodedata


def normalize(text):
    return "".join(ch for ch in unicodedata.normalize("NFKC", text).casefold() if ch.isalnum())


def distance(reference, hypothesis):
    row = list(range(len(hypothesis) + 1))
    for i, expected in enumerate(reference, start=1):
        new = [i]
        for j, observed in enumerate(hypothesis, start=1):
            new.append(min(new[-1] + 1, row[j] + 1, row[j - 1] + (expected != observed)))
        row = new
    return row[-1]


def aligned_chars(gold, observed):
    rows = [list(range(len(observed) + 1))]
    for i, expected in enumerate(gold, 1):
        row = [i]
        for j, actual in enumerate(observed, 1):
            row.append(min(row[-1] + 1, rows[-1][j] + 1, rows[-1][j - 1] + (expected != actual)))
        rows.append(row)
    result = [""] * len(gold)
    i, j = len(gold), len(observed)
    while i or j:
        if i and j and rows[i][j] == rows[i - 1][j - 1] + (gold[i - 1] != observed[j - 1]):
            result[i - 1] = observed[j - 1] + result[i - 1]
            i -= 1
            j -= 1
        elif i and rows[i][j] == rows[i - 1][j] + 1:
            i -= 1
        else:
            slot = max(0, i - 1)
            result[slot] = observed[j - 1] + result[slot]
            j -= 1
    return result


def score_asr(run, plan):
    left, right = run["intervalMs"]
    utterances = sorted([u for clip in run["audio"] for u in clip["utterances"]], key=lambda row: row["startMs"])
    words = [word for u in utterances for word in u.get("correctedWords", u["words"])]
    rows = [cue for cue in plan["subtitleCues"] if cue["startMs"] >= left and cue["endMs"] <= right]
    gold = normalize("".join(row["text"] for row in rows))
    observed = normalize("".join(row["text"] for row in utterances))
    edits = distance(gold, observed)
    term_rows = []
    for cue in rows:
        text = normalize(cue["text"])
        targets = [(term, normalize(term), i) for term in plan["scoreTerms"] for i in range(len(text))
                   if text.startswith(normalize(term), i)]
        if not targets:
            continue
        chosen = [w["text"] for w in words if cue["startMs"] - 250 <= (w["startMs"] + w["endMs"]) / 2 < cue["endMs"] + 250]
        hyp = normalize("".join(chosen))
        alignment = aligned_chars(text, hyp)
        for term, nterm, start in targets:
            actual = "".join(alignment[start:start + len(nterm)])
            term_rows.append({"term": term, "expected": nterm, "actual": actual, "hit": nterm == actual,
                              "errors": distance(nterm, actual), "startMs": cue["startMs"], "endMs": cue["endMs"]})
    fields = [field for source in run["ocr"] for field in source["fields"]] + [field for u in utterances for field in u["fields"]]
    unique_fields = {(row["keyword"], row["value"]) for row in fields}
    hit_count = sum(row["hit"] for row in term_rows)
    term_chars = sum(len(row["expected"]) for row in term_rows)
    term_errors = sum(row["errors"] for row in term_rows)
    return {"utterances": len(utterances), "asrCueCount": len(rows), "fullCharacters": len(gold), "fullErrors": edits,
            "fullCER": edits / len(gold), "termOccurrences": len(term_rows), "termHits": hit_count,
            "termHitRate": hit_count / len(term_rows), "termCharacters": term_chars, "termErrors": term_errors,
            "termCER": term_errors / term_chars, "termRows": term_rows,
            "ruleOnlyFields": len(fields), "distinctRuleOnlyFields": len(unique_fields), "initialPrompt": run["policyPrompt"],
            "appliedAsrCorrections": sum(len(u.get("lexiconCorrections", [])) for u in utterances)}


def score_vision(run, plan):
    kept = set(run["kept"])
    labels = plan["redundancy"]
    in_window = lambda at, window: window[0] <= at < window[1]
    redundant = {r["i"] for r in run["candidates"] if r["visualRepeat"]
                 or any(in_window(r["timestampMs"], labels[key]) for key in ("openingMs", "outroMs"))}
    repeated = {r["i"] for r in run["candidates"] if r["visualRepeat"]}
    windows = []
    for window in plan["referenceHighValueWindowsMs"]:
        if not in_window(window[0], run["intervalMs"]):
            continue
        keyframes = [r["i"] for r in run["candidates"] if in_window(r["timestampMs"], window) and r["i"] not in redundant]
        retained = sorted(set(keyframes) & kept)
        windows.append({"windowMs": window, "nonRedundantCandidates": len(keyframes), "retained": len(retained)})
    return {"candidateFrames": len(run["candidates"]), "retainedFrames": len(kept), "redundantKept": len(kept & redundant),
            "visualRepeatKept": len(kept & repeated), "visualRepeatRaw": len(repeated), "quarantined": len(run["candidates"]) - len(kept),
            "ocrRequests": len(run["ocr"]), "ocrFramesWithText": sum(bool(row["regions"]) for row in run["ocr"]),
            "ocrRegions": sum(len(row["regions"]) for row in run["ocr"]),
            "keyWindowCount": len(windows), "keyWindowsCovered": sum(row["retained"] > 0 for row in windows), "keyWindows": windows}


def score(plan, out):
    names = ["pass1-v1-train", "pass2-v1-heldout", "pass2-v2-heldout", "rollback-v1-heldout"]
    rows = {}
    for name in names:
        run = json.loads((out / f"{name}.json").read_text(encoding="utf-8"))
        rows[name] = {**score_vision(run, plan), **score_asr(run, plan)}
    a, b = (rows[f"pass2-{version}-heldout"] for version in ("v1", "v2"))
    difference = {
        "redundantReduction": 1 - b["redundantKept"] / a["redundantKept"],
        "visualRepeatReduction": 1 - b["visualRepeatKept"] / a["visualRepeatKept"],
        "ocrRequestReduction": 1 - b["ocrRequests"] / a["ocrRequests"],
        "termCERImprovement": a["termCER"] - b["termCER"],
        "termHitRateChange": b["termHitRate"] - a["termHitRate"],
        "fullCERImprovement": a["fullCER"] - b["fullCER"],
        "highValueWindowRecall": b["keyWindowsCovered"] / a["keyWindowsCovered"],
        "highValueFrameRetention": sum(r["retained"] for r in b["keyWindows"]) / sum(r["retained"] for r in a["keyWindows"]),
        "qualityPassed": b["fullErrors"] <= a["fullErrors"] and b["termErrors"] < a["termErrors"] and b["appliedAsrCorrections"] > 0,
    }
    (out / "metrics.json").write_text(json.dumps({"passes": rows, "paired": difference}, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(difference), flush=True)
    return difference
