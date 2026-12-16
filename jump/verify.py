"""Independent CSV path. No NaFT server, JavaScript or spreadsheet runtime required."""
import csv
import io
import json
import re
import sys
from base64 import b64decode
from datetime import datetime, date
from pathlib import Path

sys.dont_write_bytecode = True
ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT.parent))
from provenance.verify import (buyer_chain, encoded, evaluate, keys, need, sha, strict_json, verify_signature)


def digest(x):
    return sha(encoded(x))


def instant(x):
    return datetime.strptime(x, "%Y-%m-%dT%H:%M:%SZ").strftime("%Y-%m-%dT%H:%M:%SZ") == x


def ident(x):
    return re.fullmatch("SYN-[A-Z0-9-]{1,60}", x)


def replay(envelope, anchor):
    m = verify_signature(envelope["manifest"], envelope["signature"], anchor)
    need(keys(m, ("schema", "issuer_id", "claim", "decision", "market", "dependencies", "history", "buyer", "raw", "pdf")), "SCHEMA")
    need(m["schema"] == "naft-agricultural-buyer/2" and m["issuer_id"] == "SYN-JUMP", "SCHEMA")
    claim, review, market = m["claim"], m["decision"], m["market"]
    need(claim["format"] == "csv" and m["pdf"] is None, "CSV_ONLY")
    raw = b64decode(m["raw"], validate=True)
    need(0 < len(raw) <= 262144, "SIZE")
    src, method = claim["source"], claim["method"]
    name = {"1.0": "method", "2.0": "method-2"}[method["version"]]
    need(encoded(method) == encoded(strict_json((ROOT / "fixtures" / (name + ".json")).read_bytes())), "PACK")
    need(keys(src, ("source", "acquired", "farm", "field", "activity", "start", "end", "use", "redistribution")), "SOURCE")
    need(src["use"] == src["redistribution"] == "SYNTHETIC_ALLOWED" and
         all(ident(src[k]) for k in ("farm", "field", "activity", "source")), "RIGHTS_OR_ID")
    need(method["from"] <= src["start"] <= src["end"] <= method["to"] and
         instant(src["acquired"]) and src["end"] <= src["acquired"][:10], "PERIOD")
    days = (date.fromisoformat(src["end"]) - date.fromisoformat(src["start"])).days + 1
    rows = csv.DictReader(io.StringIO(raw.decode("utf-8-sig")), strict=True)
    fields = "evidence farm field activity start end kind value unit".split()
    need(sorted(rows.fieldnames) == sorted(fields), "HEADER")
    evidence, inputs, refs = [], {}, {}
    for r in rows:
        k = r["kind"]
        need(keys(r, fields) and ident(r["evidence"]) and r["evidence"] not in refs.values() and
             all(src[f] == r[f] for f in fields[1:6]), "REFERENCE")
        need(k not in inputs and method["units"][k] == r["unit"] and re.fullmatch("0|[1-9][0-9]{0,8}", r["value"]), "INPUT")
        refs[k], inputs[k] = r["evidence"], int(r["value"])
        evidence.append({**src, **r, "rawHash": sha(raw), "version": method["version"],
                         "missing": False, "verification": "STRUCTURE_CHECKED"})
    f = method["factors"]
    need(set(inputs) == set(method["units"]) and days >= inputs["drainage"] >= inputs["baseline"] + f["extension"], "EVIDENCE_REQUIRED")
    q = inputs["area"] * f["saving"] // 10
    need(q > 0, "AREA")
    expected = dict(claimId=src["activity"], source=src, format="csv", method=method, methodHash=digest(method),
                    inputs=inputs, refs=refs, evidence=evidence, micro=q)
    scope = digest(expected)
    need(encoded({**expected, "scope": scope}) == encoded(claim), "CLAIM")
    need(keys(review, ("scope", "actor", "at", "expires", "reason")), "DECISION")
    need(review["scope"] == scope and ident(review["actor"]) and review["reason"] == "SYNTHETIC_REPLAY_REVIEWED"
         and instant(review["at"]) and instant(review["expires"]) and src["acquired"] <= review["at"] < review["expires"], "DECISION")
    previous, seen, at = None, set(), ""
    for event in m["history"]:
        need(event["previous"] == previous and re.fullmatch("[a-f0-9]{64}", event["scope"]) and event["scope"] not in seen
             and event["result"] == "REPRODUCED" and instant(event["at"]) and at <= event["at"], "HISTORY")
        previous, at = digest(event), event["at"]
        seen.add(event["scope"])
    need(m["history"][-1]["scope"] == scope and at == review["at"], "HEAD")
    need(market == dict(state="VERIFIED", eligible=False, verifiedMicro=None, certifiedMicro=None, registry="UNCONFIRMED"), "MARKET")
    deps = dict(evidence=digest([src, "csv", [sha(raw)] * len(evidence)]), field=digest([src["field"], inputs["area"]]),
                formula=digest(method["formula"]), factor=digest(f), method=digest(method), approval=digest(review),
                eligibility=digest(market), threshold=f["extension"])
    need(deps == m["dependencies"], "DEPENDENCIES")
    normalized = dict(lot_id=src["activity"], as_of=at[:10], price_jpy_per_t="3000", probability_bps=10000, fee_bps=0, cost_jpy="0")
    normalized["quantity_tco2e"] = f"{q // 1000000}.{q % 1000000:06d}".rstrip("0").rstrip(".")
    result = evaluate({**normalized, "quantity_micro": str(q)})
    buyer_chain(m["buyer"], normalized, str(q), result)
    return dict(status="REPRODUCED", scope=scope, micro=q, grossJPY=result["gross_jpy"], asOf=at,
                eligible=False, authenticity="UNCONFIRMED", certification="UNCONFIRMED")


if __name__ == "__main__":
    try:
        print(json.dumps(replay(*(strict_json(Path(p).read_bytes()) for p in sys.argv[1:]))))
    except Exception as error:
        sys.exit("REVIEW_REQUIRED " + str(error))
