"""Independent oracle for the quantification engine (packages/quantification-engine/).

Written separately from the JavaScript engine: it reads the same methodology packs and activity
records as JSON and evaluates them with Python's fractions.Fraction and datetime.date. It shares no
code with the engine. Input on stdin: {"packs": [...], "cases": [{"ref": {...}, "activity": {...}}]}.
Output on stdout: one result per case with the status, the exact components and the rounded quantity.
"""
import json
import sys
from datetime import date
from fractions import Fraction


def num(text):
    if "/" in text:
        n, d = text.split("/")
        return Fraction(int(n), int(d))
    return Fraction(text)


def floor_dec(x, places):
    scale = 10 ** places
    m = (x * scale).numerator // (x * scale).denominator  # floor division rounds toward -inf
    sign = "-" if m < 0 else ""
    m = abs(m)
    whole, frac = divmod(m, scale)
    return sign + str(whole) + ("." + str(frac).rjust(places, "0") if places else "")


def exact(x):
    return str(x.numerator) if x.denominator == 1 else f"{x.numerator}/{x.denominator}"


def evaluate(expr, env):
    if "const" in expr:
        return num(expr["const"])
    if "input" in expr:
        return env["inputs"][expr["input"]]
    if "param" in expr:
        return num(env["params"][expr["param"]]["value"])
    if "ref" in expr:
        return env["formula"](expr["ref"])
    args = [evaluate(a, env) for a in expr["args"]]
    op = expr["op"]
    if op == "add":
        return sum(args, Fraction(0))
    if op == "mul":
        out = Fraction(1)
        for a in args:
            out *= a
        return out
    if op == "min":
        return min(args)
    if op == "max":
        return max(args)
    if op == "sub":
        return args[0] - args[1]
    if op == "div":
        return args[0] / args[1]
    if op == "max0":
        return max(args[0], Fraction(0))
    raise ValueError("operator " + op)


def condition(c, value, params):
    operand = num(params[c["param"]]["value"]) if "param" in c else c.get("value")
    if c["op"] == "in":
        return value in c["values"]
    if isinstance(value, (bool, str)):
        return {"eq": value == operand, "neq": value != operand}.get(c["op"], False)
    y = operand if isinstance(operand, Fraction) else num(operand)
    return {"eq": value == y, "neq": value != y, "gt": value > y, "gte": value >= y, "lt": value < y, "lte": value <= y}[c["op"]]


def run(pack, activity):
    if pack is None:
        return {"status": "UNKNOWN_METHODOLOGY"}
    if pack["status"] != "EXECUTABLE":
        return {"status": pack["status"]}
    given = activity["inputs"]
    values, missing, invalid = {}, [], []
    used = set(c["input"] for c in pack["applicable_conditions"])
    def collect(e):
        if "input" in e:
            used.add(e["input"])
        for a in e.get("args", []):
            collect(a)
    for f in pack["formulas"].values():
        collect(f)
    for name in sorted(pack["inputs"]):
        d = pack["inputs"][name]
        v = given.get(name)
        if v is None:
            if d["required"] or name in used:
                missing.append(name)
            continue
        if d["kind"] == "boolean":
            (values.__setitem__(name, v) if isinstance(v, bool) else invalid.append(name))
        elif d["kind"] == "enum":
            (values.__setitem__(name, v) if v in d["values"] else invalid.append(name))
        else:
            try:
                x = num(v)
                if "min" in d and x < num(d["min"]):
                    invalid.append(name)
                else:
                    values[name] = x
            except (ValueError, ZeroDivisionError):
                invalid.append(name)
    unknown = [n for n in given if n not in pack["inputs"]]
    if missing:
        return {"status": "MISSING_INPUT"}
    if invalid or unknown:
        return {"status": "INVALID_INPUT"}
    try:
        start = date.fromisoformat(activity["monitoring"]["start"])
        end = date.fromisoformat(activity["monitoring"]["end"])
    except ValueError:
        return {"status": "INVALID_MONITORING_PERIOD"}
    days = (end - start).days + 1
    if days < 1 or days < pack["monitoring_period"]["min_days"] or days > pack["monitoring_period"]["max_days"]:
        return {"status": "INVALID_MONITORING_PERIOD"}
    values["monitoring_days"] = Fraction(days)
    types = set(e["type"] for e in activity["evidence"])
    if any(r["required"] and r["type"] not in types for r in pack["evidence_requirements"]):
        return {"status": "MISSING_EVIDENCE"}
    params = pack["parameters"]
    if not all(condition(c, values[c["input"]], params) for c in pack["applicable_conditions"]):
        return {"status": "NOT_APPLICABLE"}
    cache = {}
    def formula(name):
        if name not in cache:
            cache[name] = evaluate(pack["formulas"][name], env)
        return cache[name]
    env = {"inputs": values, "params": params, "formula": formula}
    gross = formula("gross_reductions")
    u = num(params[pack["uncertainty"]["relative_half_width_param"]]["value"])
    low = max(gross * (1 - u), Fraction(0))
    places = pack["output"]["decimals"]
    return {"status": "COMPUTED", "days": days,
            "components": {k: exact(formula(k)) for k in ["baseline_emissions", "project_emissions", "leakage", "gross_reductions"]},
            "quantity": floor_dec(low, places), "quantity_exact": exact(low)}


def main():
    payload = json.load(sys.stdin)
    packs = {(p["methodology_id"], p["methodology_version"]): p for p in payload["packs"]}
    out = [run(packs.get((c["ref"]["methodology_id"], c["ref"]["methodology_version"])), c["activity"]) for c in payload["cases"]]
    json.dump(out, sys.stdout, sort_keys=True)


if __name__ == "__main__":
    main()
