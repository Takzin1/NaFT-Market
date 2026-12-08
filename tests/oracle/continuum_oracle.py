#!/usr/bin/env python3
"""Independent oracle for the P84 comparison (Project CONTINUUM).

Written separately from packages/evidence-graph/incremental.mjs and
scripts/research/lib/synthetic-world.mjs, from the semantics written in
docs/SCALABILITY_REPORT.md. Standard library only; no network, no files written.

Two modes, chosen by the "mode" field of the JSON on stdin:

world   : {"mode": "world", "cases": [{"spec": {...}, "pre": [...], "changes": [...]}]}
          Evaluates every Claim of the world before and after the changes with exact
          integer arithmetic and returns one label per Claim (NONE / PROVENANCE / SEMANTIC).
          stdout: {"results": [{"labels": {claim_id: label}}]}

recount : {"mode": "recount", "scenarios": [{"labels": "NPS...", "market": "1101..." | null,
          "decisions": {"A": "SSF...", ...}, "reported": {"A": {...confusion...}, ...}}]}
          Recounts TP/FP/FN/TN and the derived rates from the per-Claim strings and compares
          them with the reported numbers. stdout: {"checked": n, "mismatches": [...]}
"""
import hashlib
import json
import sys


# ----------------------------------------------------------------------------- world
def apply_changes(spec, changes):
    leaves = {l["id"]: dict(l) for l in spec["leaves"]}
    rules = {r["id"]: {"id": r["id"], "version": r["version"], "params": dict(r["params"])} for r in spec["rules"]}
    for ch in changes:
        t = ch.get("type")
        if t == "rule_param":
            r = rules.get(ch["id"])
            if r is None:
                continue
            if ch["param"] in r["params"] and r["params"][ch["param"]] == ch["value"]:
                continue
            params = dict(r["params"])
            params[ch["param"]] = ch["value"]
            rules[ch["id"]] = {"id": r["id"], "version": r["version"] + 1, "params": params}
            continue
        leaf = leaves.get(ch.get("id"))
        if leaf is None:
            continue  # a node the world does not have: nothing changes
        if t == "evidence_meta":
            leaf["uri"] = ch["uri"]
        elif t in ("evidence_value", "x_vendor_patch"):
            leaf["value"] = ch["value"]
            leaf["content"] = ch["content"]
        elif t == "evidence_revoke":
            leaf["revoked"] = True
    return {"leaves": list(leaves.values()), "rules": list(rules.values()), "derived": spec["derived"], "claims": spec["claims"]}


def evaluate(spec):
    leaves = {l["id"]: l for l in spec["leaves"]}
    derived = {d["id"]: d for d in spec["derived"]}
    rules = {r["id"]: r for r in spec["rules"]}
    memo = {}

    def value(node):
        if node in leaves:
            leaf = leaves[node]
            return (0, True) if leaf["revoked"] else (leaf["value"], False)
        if node in memo:
            return memo[node]
        d = derived[node]
        total, missing = 0, False
        for i in d["inputs"]:
            v, m = value(i)
            total += v
            missing = missing or m
        op, k = d["op"], d["k"]
        if op == "sum":
            v = total
        elif op == "scale":
            v = (total * k) // 100
        elif op == "floor10":
            v = (total // 10) * 10
        elif op == "clamp":
            v = min(max(total, 0), k)
        else:
            raise ValueError("unknown op " + op)
        memo[node] = (v, missing)
        return memo[node]

    def collect(node, out_leaves, out_derived):
        if node in leaves:
            out_leaves.add(node)
            return
        out_derived.add(node)
        for i in derived[node]["inputs"]:
            collect(i, out_leaves, out_derived)

    result = {}
    for c in spec["claims"]:
        total, missing = 0, False
        for i in c["inputs"]:
            v, m = value(i)
            total += v
            missing = missing or m
        rule = rules[c["rule"]]
        p = rule["params"]
        q = (total * p["factor"]) // 100
        if missing:
            status = "MISSING_EVIDENCE"
        elif q >= p["threshold"]:
            status = "PASS"
        else:
            status = "FAIL"
        quantity = min(q, p["cap"]) if status == "PASS" else 0
        ls, ds = set(), set()
        for i in c["inputs"]:
            collect(i, ls, ds)
        # Canonical form chosen here, independently of the JavaScript serialisation: only equality matters.
        prov = json.dumps({
            "leaves": [[leaves[x]["id"], leaves[x]["value"], leaves[x]["content"], leaves[x]["uri"], bool(leaves[x]["revoked"])] for x in sorted(ls)],
            "derived": [[derived[x]["id"], derived[x]["op"], derived[x]["k"], derived[x]["inputs"]] for x in sorted(ds)],
            "rule": [rule["id"], rule["version"], sorted(rule["params"].items())],
        }, sort_keys=True, separators=(",", ":"))
        result[c["id"]] = (status, quantity, hashlib.sha256(prov.encode("utf-8")).hexdigest())
    return result


def world_case(case):
    spec = case["spec"]
    if case.get("pre"):
        spec = apply_changes(spec, case["pre"])
    before = evaluate(spec)
    after = evaluate(apply_changes(spec, case["changes"]))
    labels = {}
    for cid, (s0, q0, p0) in before.items():
        s1, q1, p1 = after[cid]
        labels[cid] = "SEMANTIC" if (s0 != s1 or q0 != q1) else ("PROVENANCE" if p0 != p1 else "NONE")
    return {"labels": labels}


# ----------------------------------------------------------------------------- recount
def ratio(a, b):
    return None if b == 0 else round(a / b, 6)


def recount_one(labels, decisions, market):
    m = {"n": 0, "stops": 0, "follow_ups": 0, "continues": 0, "tp": 0, "fp": 0, "fn": 0, "tn": 0,
         "impact": 0, "impact_covered": 0, "unrelated": 0, "unrelated_continued": 0, "unknown": 0, "unknown_stopped": 0}
    for i, lab in enumerate(labels):
        if market is not None and market[i] != "1":
            continue
        d = decisions[i]
        m["n"] += 1
        if d == "S":
            m["stops"] += 1
        elif d == "F":
            m["follow_ups"] += 1
        else:
            m["continues"] += 1
        if lab == "U":
            m["unknown"] += 1
            if d == "S":
                m["unknown_stopped"] += 1
            continue
        need, stop = lab == "S", d == "S"
        if need and stop:
            m["tp"] += 1
        elif need:
            m["fn"] += 1
        elif stop:
            m["fp"] += 1
        else:
            m["tn"] += 1
        if lab != "N":
            m["impact"] += 1
            if d != "C":
                m["impact_covered"] += 1
        else:
            m["unrelated"] += 1
            if d == "C":
                m["unrelated_continued"] += 1
    m["precision"] = ratio(m["tp"], m["tp"] + m["fp"])
    m["recall"] = ratio(m["tp"], m["tp"] + m["fn"])
    m["over_stop_rate"] = ratio(m["fp"], m["fp"] + m["tn"])
    m["miss_rate"] = ratio(m["fn"], m["tp"] + m["fn"])
    m["impact_missed"] = m["impact"] - m["impact_covered"]
    m["unrelated_continuation_rate"] = ratio(m["unrelated_continued"], m["unrelated"])
    return m


def recount(payload):
    mismatches, checked = [], 0
    for sc in payload["scenarios"]:
        for method, reported in sc["reported"].items():
            if reported is None:
                continue
            got = recount_one(sc["labels"], sc["decisions"][method], sc.get("market"))
            checked += 1
            for key, val in got.items():
                rep = reported.get(key)
                if isinstance(val, float) or isinstance(rep, float):
                    same = rep is not None and val is not None and abs(rep - val) <= 1e-6
                else:
                    same = rep == val
                if not same:
                    mismatches.append({"scenario": sc.get("id"), "method": method, "field": key, "reported": rep, "oracle": val})
    return {"checked": checked, "mismatches": mismatches}


def main():
    payload = json.load(sys.stdin)
    if payload.get("mode") == "world":
        out = {"results": [world_case(c) for c in payload["cases"]]}
    elif payload.get("mode") == "recount":
        out = recount(payload)
    else:
        raise SystemExit("unknown mode")
    json.dump(out, sys.stdout)


if __name__ == "__main__":
    main()
