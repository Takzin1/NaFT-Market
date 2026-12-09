#!/usr/bin/env python3
"""Independent oracle for the producer revenue distribution (P82).

Written separately from packages/distribution-engine/distribution.mjs from the rules in
docs/PRODUCER_DISTRIBUTION_ENGINE.md, with exact rational arithmetic (fractions.Fraction)
instead of BigInt integer division. Standard library only; no network, no files written.

stdin : JSON {"cases": [{"gross", "market_fee", "seller_receipt", "unit", "deductions": {...}, "shares": [...]}]}
        (amounts are decimal strings of minor units)
stdout: JSON {"results": [{...same fields as distributionDigestInput...} | {"error": code}]}
"""
import json
import sys
from fractions import Fraction
from math import floor

BPS = 10000


def split(total, shares):
    """Largest remainder: floor of the exact quota, then +1 to the largest fractional parts.

    Ties are broken by producer_ref in ascending order (refs are ASCII, so Python's string
    order equals JavaScript's code-unit order)."""
    shares = sorted(shares, key=lambda s: s["producer_ref"])
    quotas = [Fraction(total * s["bps"], BPS) for s in shares]
    base = [floor(q) for q in quotas]
    leftover = total - sum(base)
    order = sorted(range(len(shares)), key=lambda i: (-(quotas[i] - base[i]), shares[i]["producer_ref"]))
    amounts = list(base)
    for i in order[:leftover]:
        amounts[i] += 1
    return [{"producer_ref": s["producer_ref"], "bps": s["bps"], "amount": a} for s, a in zip(shares, amounts)]


def run(case):
    gross, fee, receipt, unit = (int(case[k]) for k in ("gross", "market_fee", "seller_receipt", "unit"))
    d = case["deductions"]
    if gross != fee + receipt:
        return {"error": "DISTRIBUTION_GROSS_MISMATCH"}
    if sum(s["bps"] for s in case["shares"]) != BPS:
        return {"error": "POLICY_SHARES_MUST_SUM_TO_10000_BPS"}
    units = Fraction(receipt, unit)
    whole = floor(units)
    residual = receipt - whole * unit
    parts = {k: floor(Fraction(whole * d[k], BPS)) for k in ("mrv_cost_bps", "coop_fee_bps", "holdback_bps")}
    pool = whole - sum(parts.values())
    allocations = split(pool, case["shares"])
    for a in allocations:
        a["amount"] *= unit
    out = {
        "gross": gross, "market_fee": fee, "seller_receipt": receipt, "unit": unit,
        "mrv_cost": parts["mrv_cost_bps"] * unit, "coop_fee": parts["coop_fee_bps"] * unit,
        "holdback": parts["holdback_bps"] * unit, "rounding_residual": residual,
        "producer_pool": pool * unit, "allocations": allocations,
        "method": "LARGEST_REMAINDER_TIES_BY_PRODUCER_REF_ASC",
    }
    # Independent conservation check (exact integers).
    assert out["seller_receipt"] == out["mrv_cost"] + out["coop_fee"] + out["holdback"] + out["rounding_residual"] + sum(a["amount"] for a in allocations)
    assert all(a["amount"] >= 0 for a in allocations)
    for k in ("gross", "market_fee", "seller_receipt", "unit", "mrv_cost", "coop_fee", "holdback", "rounding_residual", "producer_pool"):
        out[k] = str(out[k])
    for a in allocations:
        a["amount"] = str(a["amount"])
    return out


def main():
    data = json.load(sys.stdin)
    json.dump({"results": [run(c) for c in data["cases"]]}, sys.stdout, separators=(",", ":"))


if __name__ == "__main__":
    main()
