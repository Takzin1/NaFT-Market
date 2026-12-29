"""Independent checker for Buyer Verification v3 (PROJECT VERITAS, Gate D).

Written separately from tools/credit-verifier/verify-credit-package-v3.mjs and shares no code with it. It has its own
canonical JSON, SHA-256 names, RFC 6962 Merkle root, Ed25519 verification (pure Python, RFC 8032 section 5.1.7) and
key-history rules, and recomputes quantities with quantification_oracle.py (fractions.Fraction).

What it derives itself: the manifest, the package signature, the evidence root, the credit history chain, the
methodology version check, the quantity and components, attestation, the registry entry and reconciliation status,
the record state, the trades total, pins, the four checks v3 adds, the registry statement comparison, the key trust
path (anchor certificate, key history, acceptance), every dimension and market eligibility.

What it takes from the JavaScript version 2 report ("given"): SECTION_STRUCTURE, EVIDENCE_DOCUMENTS, EVIDENCE_PROOFS,
METHODOLOGY_PACK, RESULT_HASH, UNCERTAINTY, LINEAGE_STRUCTURE, LINEAGE_VALUES, RECORD_CONSISTENCY, RECOMPUTATION and
whether version 2 stopped before the content checks. Those are covered by the version 2 tests.

Input on stdin: {"cases": [{"package": ..., "context": ..., "given": {...}}]}. Output: one result per case.
"""
import base64
import hashlib
import json
import os
import sys
from datetime import datetime, timezone

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from quantification_oracle import run as quantify  # noqa: E402

DIMENSIONS = ["integrity", "reproducibility", "provenance", "attestation", "registry", "rights", "freshness"]
ORDER = ["FAIL", "STALE", "UNKNOWN", "NOT_APPLICABLE", "PASS"]
DEPENDENT = {"BUNDLED_WITH_ARTIFACT", "SAME_RESPONSE", "UNDECLARED"}
# Finding and dispute codes the market records for a suspected double claim, and the bare check names.
SUSPECTED = {n + s for n in ("DOUBLE_ISSUANCE", "DOUBLE_COUNTING", "DOUBLE_TRANSFER") for s in ("", "_SUSPECTED")}
PACKAGE_SCHEMA = "nftm-credit-verification-package/2"
SIGNATURE_SCHEMA = "nftm-credit-package-signature/2"
SECTIONS = ["credit", "methodology", "activity", "evidence", "quantification", "uncertainty", "lineage", "history", "reconciliation", "trades"]
DAY = 86400000


# ---- encodings -------------------------------------------------------------------------------------------------------
def canonical(v):
    if isinstance(v, list):
        return "[" + ",".join(canonical(x) for x in v) + "]"
    if isinstance(v, dict):
        return "{" + ",".join(json.dumps(k, ensure_ascii=False) + ":" + canonical(v[k]) for k in sorted(v)) + "}"
    return json.dumps(v, ensure_ascii=False)


def sha(text):
    return hashlib.sha256(text if isinstance(text, bytes) else text.encode("utf-8")).hexdigest()


def hash_of(v):
    return sha(canonical(v))


def b64url(s):
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def key_id(pub):
    try:
        return "ed25519-" + sha(b64url(pub))[:24]
    except Exception:
        return None


def iso_ms(s):
    if not isinstance(s, str) or len(s) != 24 or not s.endswith("Z") or s[10] != "T" or s[19] != ".":
        return None
    try:
        d = datetime.strptime(s, "%Y-%m-%dT%H:%M:%S.%fZ").replace(tzinfo=timezone.utc)
    except ValueError:
        return None
    return int(d.timestamp() * 1000)


def ms_iso(ms):
    d = datetime.fromtimestamp(ms / 1000, tz=timezone.utc)
    return d.strftime("%Y-%m-%dT%H:%M:%S.") + "%03dZ" % (ms % 1000)


def worst(statuses):
    for s in ORDER:
        if s in statuses:
            return s
    return "PASS"


# ---- Ed25519 (RFC 8032, verification only) ---------------------------------------------------------------------------
P = 2 ** 255 - 19
Q = 2 ** 252 + 27742317777372353535851937790883648493
D = -121665 * pow(121666, P - 2, P) % P
SQRT_M1 = pow(2, (P - 1) // 4, P)


def _recover_x(y, sign):
    if y >= P:
        return None
    x2 = (y * y - 1) * pow(D * y * y + 1, P - 2, P)
    if x2 % P == 0:
        return None if sign else 0
    x = pow(x2, (P + 3) // 8, P)
    if (x * x - x2) % P != 0:
        x = x * SQRT_M1 % P
    if (x * x - x2) % P != 0:
        return None
    if (x & 1) != sign:
        x = P - x
    return x


_GY = 4 * pow(5, P - 2, P) % P
_GX = _recover_x(_GY, 0)
_G = (_GX, _GY, 1, _GX * _GY % P)


def _add(a, b):
    A = (a[1] - a[0]) * (b[1] - b[0]) % P
    B = (a[1] + a[0]) * (b[1] + b[0]) % P
    C = 2 * a[3] * b[3] * D % P
    E = 2 * a[2] * b[2] % P
    e, f, g, h = B - A, E - C, E + C, B + A
    return (e * f % P, g * h % P, f * g % P, e * h % P)


def _mul(s, pt):
    acc = (0, 1, 1, 0)
    while s > 0:
        if s & 1:
            acc = _add(acc, pt)
        pt = _add(pt, pt)
        s >>= 1
    return acc


def _decompress(b):
    if len(b) != 32:
        return None
    y = int.from_bytes(b, "little")
    sign = y >> 255
    y &= (1 << 255) - 1
    x = _recover_x(y, sign)
    return None if x is None else (x, y, 1, x * y % P)


def ed25519_verify(pub_b64, msg, sig_b64):
    try:
        pub, sig = b64url(pub_b64), b64url(sig_b64)
    except Exception:
        return False
    if len(pub) != 32 or len(sig) != 64:
        return False
    A, R = _decompress(pub), _decompress(sig[:32])
    if A is None or R is None:
        return False
    s = int.from_bytes(sig[32:], "little")
    if s >= Q:
        return False
    h = int.from_bytes(hashlib.sha512(sig[:32] + pub + msg).digest(), "little") % Q
    left, right = _mul(s, _G), _add(R, _mul(h, A))
    return (left[0] * right[2] - right[0] * left[2]) % P == 0 and (left[1] * right[2] - right[1] * left[2]) % P == 0


# ---- RFC 6962 Merkle root ----------------------------------------------------------------------------------------------
def merkle_root(hex_leaves):
    def root(nodes):
        if len(nodes) == 1:
            return nodes[0]
        k = 1
        while k * 2 < len(nodes):
            k *= 2
        return hashlib.sha256(b"\x01" + root(nodes[:k]) + root(nodes[k:])).digest()
    if not hex_leaves:
        return sha("")
    return root([hashlib.sha256(b"\x00" + bytes.fromhex(x)).digest() for x in hex_leaves]).hex()


# ---- key history (Gate C rules) -----------------------------------------------------------------------------------------
HISTORY_GENESIS = hash_of({"schema": "nftm-key-history/1", "genesis": True})


def history_ok(entries, pinned):
    head, state = HISTORY_GENESIS, {}
    for i, e in enumerate(entries):
        if not isinstance(e, dict) or e.get("seq") != i + 1:
            return False
        body = {k: v for k, v in e.items() if k != "entry_hash"}
        if e.get("previous_hash") != head or hash_of(body) != e.get("entry_hash"):
            return False
        head = e["entry_hash"]
        k = state.get(e.get("key_id"))
        if e.get("event") == "KEY_REGISTERED":
            if k:
                return False
            state[e["key_id"]] = "ACTIVE"
        elif k is None or k == "REVOKED":
            return False
        else:
            state[e["key_id"]] = "RETIRED" if e.get("event") == "KEY_RETIRED" else "REVOKED"
    if pinned:
        if pinned.get("seq") == 0:
            return pinned.get("entry_hash") == HISTORY_GENESIS
        n = pinned.get("seq")
        return isinstance(n, int) and 0 < n <= len(entries) and entries[n - 1].get("entry_hash") == pinned.get("entry_hash")
    return True


def key_refusal(entries, kid, signed_at, now, domain):
    mine = [e for e in entries if e.get("key_id") == kid and e.get("at_ms", 0) <= now]
    reg = next((e for e in mine if e.get("event") == "KEY_REGISTERED"), None)
    if reg is None:
        return "KEY_NOT_IN_HISTORY"
    if reg.get("domain") != domain:
        return "KEY_DOMAIN_MISMATCH"
    if any(e.get("event") == "KEY_REVOKED" for e in mine):
        return "KEY_REVOKED"
    if signed_at < reg.get("valid_from_ms", 0):
        return "SIGNED_BEFORE_KEY_VALID"
    if reg.get("valid_until_ms") is not None and signed_at > reg["valid_until_ms"]:
        return "SIGNED_AFTER_KEY_EXPIRED"
    ret = next((e for e in mine if e.get("event") == "KEY_RETIRED"), None)
    if ret is not None and signed_at >= ret.get("at_ms"):
        return "SIGNED_AFTER_KEY_RETIRED"
    return None


def independent(channel, artifact):
    return isinstance(channel, str) and channel != "" and channel not in DEPENDENT and channel != artifact


# ---- one package ---------------------------------------------------------------------------------------------------
def check(pkg, ctx, given):
    now = ctx.get("nowMs")
    policy = {"max_package_age_ms": 7 * DAY, "max_reconciliation_age_ms": 30 * DAY, "max_statement_age_ms": 7 * DAY, "clock_skew_ms": 300000}
    policy.update(ctx.get("policy") or {})
    artifact = ctx.get("artifactChannel") or "MARKET_API"
    trust = ctx.get("trust") or {}
    if trust.get("schema") == "nftm-buyer-trust/1":
        pkeys, anchors = trust.get("package_keys") or [], trust.get("anchors") or []
    else:
        pkeys, anchors = [{"key_id": k, "public_key": v, "obtained_via": {"channel": "UNDECLARED"}} for k, v in trust.items()], []
    m, sg = pkg.get("manifest") or {}, pkg.get("signature") or {}
    s = pkg.get("sections") if isinstance(pkg.get("sections"), dict) else {}
    g = lambda name: given.get(name)  # noqa: E731
    out_added = {}

    # Trust path of the signing key.
    keys = {k["key_id"]: k["public_key"] for k in pkeys if isinstance(k, dict) and isinstance(k.get("public_key"), str) and key_id(k["public_key"]) == k.get("key_id")}
    direct = next((k for k in pkeys if isinstance(k, dict) and k.get("key_id") == sg.get("key_id") and k.get("key_id") in keys), None)
    path = None
    if direct:
        ch = (direct.get("obtained_via") or {}).get("channel", "UNDECLARED")
        path = ("DIRECT_PIN", ch, independent(ch, artifact))
    bundle = ctx.get("bundle")
    history = (bundle or {}).get("key_history") or [] if bundle else None
    hist_ok = history_ok(history, trust.get("pinned_history_head")) if bundle else None
    cert_rejected = False
    if bundle and path is None:
        reg = next((e for e in history if e.get("event") == "KEY_REGISTERED" and e.get("key_id") == sg.get("key_id")), None)
        if reg and (reg.get("authorization") or {}).get("kind") == "ANCHOR_CERTIFIED" and reg.get("domain") == "MARKET_PACKAGE":
            cert = next((c for c in (bundle.get("certificates") or []) if c.get("subject_key_id") == sg.get("key_id")), None)
            anchor = next((a for a in anchors if a.get("anchor_key_id") == reg["authorization"].get("anchor_key_id")), None)
            ok = False
            if cert and anchor:
                body = {k: v for k, v in cert.items() if k != "signature"}
                issuer = next((a for a in anchors if a.get("anchor_key_id") == cert.get("issuer_key_id")), None)
                ok = (issuer is not None and issuer.get("domain") == cert.get("domain") and ed25519_verify(issuer["public_key"], canonical(body).encode(), cert.get("signature", ""))
                      and cert.get("subject_key_id") == key_id(str(cert.get("subject_public_key")))
                      and reg["authorization"].get("certificate_hash") == hash_of(body) and reg.get("public_key") == cert.get("subject_public_key"))
            valid_anchor = anchor is not None and anchor.get("anchor_key_id") == key_id(str(anchor.get("public_key")))
            if ok and valid_anchor:
                keys[sg["key_id"]] = reg["public_key"]
                ch = (anchor.get("obtained_via") or {}).get("channel", "UNDECLARED")
                path = ("ANCHOR_CERTIFIED", ch, independent(ch, artifact))
            else:
                cert_rejected = True

    # Version 2 checks this checker derives itself.
    v = {}
    stopped = bool(g("stopped"))
    v["PACKAGE_SCHEMA"] = "PASS" if pkg.get("schema") == PACKAGE_SCHEMA else "FAIL"
    listed = m.get("sections") if isinstance(m.get("sections"), list) else []
    names = [x.get("name") for x in listed]
    manifest_ok = (m.get("schema") == PACKAGE_SCHEMA and all(x in s and x in names for x in SECTIONS) and all(x in SECTIONS for x in list(s) + names)
                   and all(hash_of(s[x["name"]]) == x.get("sha256") for x in listed if x.get("name") in s))
    v["MANIFEST"] = "PASS" if manifest_ok else "FAIL"
    trusted = keys.get(sg.get("key_id"))
    if not isinstance(trusted, str) or key_id(trusted) != sg.get("key_id"):
        sig_status, sig_detail = "FAIL", "KEY_NOT_IN_TRUSTED_LIST"
    elif sg.get("manifest_hash") != hash_of(m) or sg.get("package_id") != m.get("package_id") or sg.get("schema") != SIGNATURE_SCHEMA:
        sig_status, sig_detail = "FAIL", "SIGNED_HEADER_DOES_NOT_MATCH_MANIFEST"
    else:
        msg = canonical({"schema": sg["schema"], "package_id": sg["package_id"], "manifest_hash": sg["manifest_hash"], "key_id": sg["key_id"], "signed_at_ms": sg.get("signed_at_ms")})
        good = ed25519_verify(trusted, msg.encode(), sg.get("signature") or "")
        sig_status, sig_detail = ("PASS", None) if good else ("FAIL", "SIGNATURE_INVALID")

    credit, ev, q = s.get("credit") or {}, s.get("evidence") or {}, s.get("quantification") or {}
    result, history_sec, meth, act = q.get("result") or {}, s.get("history") or {}, s.get("methodology") or {}, s.get("activity") or {}
    leaves = ev.get("leaves") if isinstance(ev.get("leaves"), list) else []
    entries = history_sec.get("entries") if isinstance(history_sec.get("entries"), list) else []
    root = None
    if leaves and all(isinstance(l.get("sha256"), str) and len(l["sha256"]) == 64 for l in leaves):
        try:
            root = merkle_root([l["sha256"] for l in leaves])
        except ValueError:
            root = None
    v["EVIDENCE_ROOT"] = "PASS" if root and ev.get("evidence_root") == root and credit.get("evidence_root") == root and result.get("evidence_root") == root else "FAIL"
    prev, chain_ok = "0" * 64, bool(entries)
    for i, e in enumerate(entries):
        body = {k: x for k, x in e.items() if k != "entry_hash"}
        if e.get("seq") != i + 1 or e.get("prev_hash") != prev or e.get("credit_id") != credit.get("credit_id") or hash_of(body) != e.get("entry_hash"):
            chain_ok = False
            break
        prev = e["entry_hash"]
    if chain_ok and (entries[-1].get("to") != credit.get("state") or history_sec.get("head") != prev):
        chain_ok = False
    v["HISTORY_CHAIN"] = "PASS" if chain_ok else "FAIL"

    pack = meth.get("pack")
    ref = act.get("methodology") or {}
    known = meth.get("known_versions") if isinstance(meth.get("known_versions"), list) else []
    sup = {k.get("methodology_version"): k.get("supersedes") for k in known}

    def reaches(ver):
        seen, x = set(), sup.get(ver)
        while x is not None and x not in seen:
            if x == ref.get("methodology_version"):
                return True
            seen.add(x)
            x = sup.get(x)
        return False
    newer = [k for k in known if k.get("methodology_version") != ref.get("methodology_version") and reaches(k.get("methodology_version"))]
    v["METHODOLOGY_VERSION"] = "WARN" if newer else "PASS"

    # Own recomputation (fractions oracle); the version 2 checks of the same layer are given.
    oracle_ok = True
    if pack and not stopped:
        try:
            o = quantify(pack, {"inputs": act.get("inputs") or {}, "monitoring": act.get("monitoring") or {}, "evidence": [{"type": l.get("type")} for l in leaves]})
            oracle_ok = o["status"] == result.get("status")
            if oracle_ok and o["status"] == "COMPUTED":
                rq, comps = result.get("quantity") or {}, result.get("components") or {}
                oracle_ok = rq.get("value") == o["quantity"] and rq.get("exact") == o["quantity_exact"] and all((comps.get(k) or {}).get("exact") == x for k, x in o["components"].items())
        except Exception:
            oracle_ok = False

    att = (credit.get("verification") or {}).get("attested_result_hash")
    last_verify = [e for e in entries if e.get("transition") in ("VERIFY", "REFRESH_VERIFICATION")]
    hist_att = ((last_verify[-1].get("evidence") or {}).get("attested_result_hash")) if last_verify else None
    rh = result.get("result_hash")
    v["ATTESTATION"] = "WARN" if not att else "PASS" if att == rh and hist_att == att else "FAIL"
    att_code = None if not att or v["ATTESTATION"] == "PASS" else ("VERIFIED_RESULT_IS_NOT_CURRENT" if att != rh else "ATTESTATION_NOT_IN_HISTORY")

    reg = credit.get("registry")
    rec = s.get("reconciliation") or {}
    findings = rec.get("findings") if isinstance(rec.get("findings"), list) else []
    open_f = [f for f in findings if isinstance(f, dict) and f.get("status") == "OPEN"]
    above = False
    if reg:
        issued = ratio(reg.get("issued_quantity"))
        ref_ok = isinstance(reg.get("registry_reference"), str) and valid_reference(reg["registry_reference"])
        ok = any(e.get("transition") == "CONFIRM_ISSUANCE" for e in entries) and issued is not None and ref_ok
        est = ratio((result.get("quantity") or {}).get("value")) if result.get("quantity") else None
        above = ok and est is not None and issued[0] * est[1] > est[0] * issued[1]
        v["REGISTRY"] = "FAIL" if not ok else "WARN" if above else "PASS"
        if any(f.get("disputing") for f in open_f):
            v["RECONCILIATION"], rec_code = "FAIL", "OPEN_DISPUTING_FINDINGS"
        elif open_f or not rec.get("reconciled"):
            v["RECONCILIATION"], rec_code = "WARN", "OPEN_FINDINGS" if open_f else "NOT_RECONCILED_SINCE_LAST_REGISTRY_CHANGE"
        else:
            v["RECONCILIATION"], rec_code = "PASS", None
    trades = s.get("trades") or {}
    items = trades.get("items") if isinstance(trades.get("items"), list) else []
    trades_ok = True
    if items:
        total = [0, 1]
        for t in items:
            x = ratio(t.get("quantity"))
            if x is None:
                trades_ok = False
                break
            total = [total[0] * x[1] + x[0] * total[1], total[1] * x[1]]
        cap = ratio(reg.get("issued_quantity")) if reg else None
        trades_ok = trades_ok and cap is not None and total[0] * cap[1] <= cap[0] * total[1] and trades.get("price_kind") == "MARKET_TRADE_SANDBOX"
    pins = ctx.get("pins") or {}
    v2pins = {k: pins[k] for k in ("evidence_root", "result_hash", "pack_hash", "history_entry") if k in pins}
    pack_hash = hash_of(pack) if pack else None
    pins_fail = any((k == "history_entry" and not any(e.get("entry_hash") == x for e in entries)) or (k != "history_entry" and {"evidence_root": root, "result_hash": rh, "pack_hash": pack_hash}[k] != x)
                    for k, x in v2pins.items())

    # The four checks v3 adds.
    created = iso_ms(m.get("created_at"))
    if not stopped:
        out_added["LINEAGE_DERIVED_VALUES"] = derived_lineage(s, given.get("RECOMPUTATION") == "PASS")
        out_added["LINEAGE_FORMULA_EDGES"] = formula_edges(s)
        out_added["METHODOLOGY_VERSION_LINKS"] = version_links(known)
        out_added["EVIDENCE_VERSION_TIMES"] = version_times(ev, created)

    dims = {}
    integrity_fail = [x for x in ("PACKAGE_SCHEMA", "MANIFEST", "EVIDENCE_ROOT", "HISTORY_CHAIN") if v[x] == "FAIL"]
    integrity_fail += [x for x in ("SECTION_STRUCTURE", "EVIDENCE_DOCUMENTS", "EVIDENCE_PROOFS", "LINEAGE_STRUCTURE", "RECORD_CONSISTENCY") if g(x) == "FAIL"]
    if stopped:
        integrity_fail = [x for x in ("PACKAGE_SCHEMA", "MANIFEST") if v[x] == "FAIL"]
    integrity_fail += [k for k, x in out_added.items() if x == "FAIL"]
    if sig_status == "FAIL" and sig_detail != "KEY_NOT_IN_TRUSTED_LIST":
        integrity_fail.append("SIGNATURE")
    dims["integrity"] = "FAIL" if integrity_fail else "UNKNOWN" if sig_status != "PASS" or stopped else "PASS"
    repro_given = any(g(x) == "FAIL" for x in ("METHODOLOGY_PACK", "RECOMPUTATION", "RESULT_HASH", "UNCERTAINTY", "LINEAGE_VALUES"))
    dims["reproducibility"] = "UNKNOWN" if stopped else "FAIL" if repro_given or not oracle_ok else "PASS"

    # Provenance.
    pv, review = [], []
    if path is None or not path[2]:
        pv.append("UNKNOWN")
    if not bundle:
        pv.append("UNKNOWN")
    elif not hist_ok:
        pv.append("FAIL")
    else:
        refusal = key_refusal(history, sg.get("key_id"), sg.get("signed_at_ms"), now, "MARKET_PACKAGE")
        if refusal == "KEY_NOT_IN_HISTORY":
            pv.append("UNKNOWN")
        elif refusal:
            pv.append("FAIL")
        elif any(e.get("key_id") == sg.get("key_id") and e.get("event") == "KEY_RETIRED" and e.get("at_ms", 0) <= now for e in history):
            pv.append("UNKNOWN")
            review.append("SIGNED_WITH_RETIRED_KEY_ON_CLAIMED_TIME")
    if not stopped and pins_fail:
        pv.append("FAIL")
    hp, behind = pins.get("history_position"), False
    if isinstance(hp, dict) and isinstance(hp.get("seq"), int) and hp["seq"] > 0:
        if len(entries) < hp["seq"]:
            behind = True
        elif entries[hp["seq"] - 1].get("entry_hash") != hp.get("entry_hash"):
            pv.append("FAIL")
    originals = ctx.get("originals")
    och = ctx.get("originalsChannel") or ("UNDECLARED" if originals is not None else None)
    compared = [l for l in leaves if originals and l.get("evidence_id") in originals]
    differ = [l for l in compared if hash_of(originals[l["evidence_id"]]) != l.get("sha256")]
    root_pinned = "evidence_root" in pins and not pins_fail and v2pins
    if differ:
        pv.append("FAIL")
    elif not ((compared and len(compared) == len(leaves) and independent(och, artifact)) or (not compared and root_pinned)):
        pv.append("UNKNOWN")
    dims["provenance"] = worst(pv)

    # Attestation.
    if stopped:
        dims["attestation"] = "UNKNOWN"
    elif v["ATTESTATION"] == "FAIL":
        dims["attestation"] = "FAIL"
    elif v["ATTESTATION"] == "WARN":
        dims["attestation"] = "UNKNOWN"
    else:
        hexbytes = ctx.get("verificationStatementHex")
        if hexbytes is None:
            dims["attestation"] = "UNKNOWN"
        elif sha(bytes.fromhex(hexbytes)) != (credit.get("verification") or {}).get("statement_sha256"):
            dims["attestation"] = "FAIL"
        else:
            dims["attestation"] = "PASS" if independent(ctx.get("statementChannel") or "UNDECLARED", artifact) else "UNKNOWN"

    # Registry.
    registry_retired = False
    if stopped:
        dims["registry"] = "UNKNOWN"
    elif not reg:
        dims["registry"] = "NOT_APPLICABLE"
    else:
        rs = []
        if v["REGISTRY"] == "FAIL" or v["RECONCILIATION"] == "FAIL":
            rs.append("FAIL")
        if v["RECONCILIATION"] == "WARN":
            rs.append("STALE" if rec_code == "NOT_RECONCILED_SINCE_LAST_REGISTRY_CHANGE" else "UNKNOWN")
        rat = iso_ms(rec.get("reconciled_at"))
        if rat is not None and now - rat > policy["max_reconciliation_age_ms"]:
            rs.append("STALE")
        copy = ctx.get("registryStatement")
        if not copy:
            rs.append("UNKNOWN")
        else:
            problems, registry_retired = statement_problems(copy.get("statement") or {}, credit, reg, rec)
            out_added["REGISTRY_STATEMENT"] = "FAIL" if problems else "PASS"
            st = copy.get("statement") or {}
            as_of = st.get("as_of_ms")
            if problems:
                rs.append("FAIL")
            elif not isinstance(as_of, int) or now - as_of > policy["max_statement_age_ms"]:
                rs.append("STALE")
            elif not independent((copy.get("obtained_via") or {}).get("channel", "UNDECLARED"), artifact):
                rs.append("UNKNOWN")
        dims["registry"] = worst(rs)
    if above:
        review.append("DECLARED_ABOVE_RESEARCH_ESTIMATE")

    # Rights.
    state = credit.get("state")
    if stopped:
        dims["rights"] = "UNKNOWN"
    else:
        bad = state not in ("ISSUED", "LISTED", "TRANSFERRED") or not trades_ok or v["HISTORY_CHAIN"] == "FAIL" or any(f.get("code") in SUSPECTED for f in open_f)
        dims["rights"] = "FAIL" if bad else "PASS"
    for f in credit.get("review_flags") or []:
        review.append("REVIEW_FLAG")

    # Freshness.
    fs = []
    if created is None:
        fs.append("UNKNOWN")
    elif created - now > policy["clock_skew_ms"]:
        fs.append("UNKNOWN")
    elif now - created > policy["max_package_age_ms"]:
        fs.append("STALE")
    if not stopped and v["METHODOLOGY_VERSION"] == "WARN":
        fs.append("STALE")
    if behind:
        fs.append("STALE")
    if stopped:
        fs.append("UNKNOWN")
    dims["freshness"] = worst(fs)

    never = state in ("RETIRED", "INVALIDATED") or registry_retired
    w = worst([dims[d] for d in DIMENSIONS])
    if never:
        elig = "FAIL"
    elif w == "PASS":
        elig = "PASS" if state == "LISTED" else "FAIL"
    else:
        elig = "UNKNOWN" if w == "NOT_APPLICABLE" else w
    return {"dimensions": dims, "eligibility": elig, "never_purchasable": never, "human_review_required": elig != "PASS" or bool(review), "added": out_added}


def ratio(t):
    s = str(t) if t is not None else ""
    if s.count("/") == 1:
        n, d = s.split("/")
        if n.lstrip("-").isdigit() and d.isdigit():
            return [int(n), int(d)]
        return None
    neg = s.startswith("-")
    body = s[1:] if neg else s
    whole, _, frac = body.partition(".")
    if not whole.isdigit() or (frac and not frac.isdigit()) or (_ and not frac):
        return None
    n = int(whole + frac) * (-1 if neg else 1)
    return [n, 10 ** len(frac)]


def valid_reference(r):
    allowed = set("ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-")
    return 3 <= len(r) <= 81 and r[0] != "-" and all(c in allowed for c in r)


def derived_lineage(s, recomputed):
    nodes = (s.get("lineage") or {}).get("nodes") or []
    a, c = s.get("activity") or {}, s.get("credit") or {}
    result = (s.get("quantification") or {}).get("result") or {}
    leaves = (s.get("evidence") or {}).get("leaves") or []
    want = {"act:" + str(a.get("activity_id")): hash_of({"activity_id": a.get("activity_id"), "methodology": a.get("methodology"), "inputs": a.get("inputs"),
                                                         "monitoring": a.get("monitoring"), "evidence": [{"evidence_id": l.get("evidence_id"), "type": l.get("type"), "sha256": l.get("sha256")} for l in leaves]})}
    first = lambda p: next((n for n in nodes if isinstance(n.get("id"), str) and n["id"].startswith(p + ":")), None)  # noqa: E731
    ver, crd, v = first("ver"), first("crd"), c.get("verification")
    if ver and v:
        status = "CURRENT" if result.get("result_hash") == v.get("attested_result_hash") else "STALE"
        want[ver["id"]] = hash_of({"verification_id": ver["id"][4:], "activity_id": a.get("activity_id"), "attested_result_hash": v.get("attested_result_hash"),
                                   "current_result_hash": result.get("result_hash"), "status": status})
        cq = c.get("quantification")
        if crd and cq:
            flags = []
            if status == "STALE":
                flags.append("VERIFICATION_STALE")
            if result.get("result_hash") != v.get("attested_result_hash"):
                flags.append("RESULT_CHANGED_SINCE_ISSUANCE")
            declared = c["registry"]["issued_quantity"] if c.get("registry") else cq.get("quantity")
            if result.get("status") != "COMPUTED":
                flags.append("RESULT_NOT_COMPUTED")
            else:
                x, y = ratio((result.get("quantity") or {}).get("exact")), ratio(declared)
                if x and y and x[0] * y[1] < y[0] * x[1]:
                    flags.append("ESTIMATE_BELOW_DECLARED")
            want[crd["id"]] = hash_of({"credit_id": crd["id"][4:], "activity_id": a.get("activity_id"), "verification_id": ver["id"][4:], "declared_quantity": declared,
                                       "unit": cq.get("unit"), "status": "FLAGGED" if flags else "CONSISTENT", "flags": flags})
    if recomputed and result.get("status") == "COMPUTED":
        aid = str(a.get("activity_id"))
        want.update({"early:" + aid: "early|COMPUTED|", "gate:" + aid: "gate|COMPUTED|", "evt:" + aid: "evt|"})
    have = {n.get("id"): n.get("value_hash") for n in nodes}
    return "FAIL" if any(i in have and have[i] != x for i, x in want.items()) else "PASS"


def formula_edges(s):
    pack, a, lin = (s.get("methodology") or {}).get("pack"), s.get("activity") or {}, s.get("lineage") or {}
    if not pack or not isinstance(pack.get("formulas"), dict):
        return "NOT_APPLICABLE"
    aid, mkey = str(a.get("activity_id")), str(pack.get("methodology_id")) + "@" + str(pack.get("methodology_version"))
    ids = {n.get("id") for n in lin.get("nodes") or []}
    for name, f in pack["formulas"].items():
        src = "calc:" + aid + ":" + name
        want = {("gate", "gate:" + aid)}
        stack = [f]
        while stack:
            e = stack.pop()
            if not isinstance(e, dict):
                continue
            if "input" in e:
                # monitoring_days is derived from the monitoring period; its node is the monitoring node.
                want.add(("input:" + e["input"], "mon:" + aid if e["input"] == "monitoring_days" else "in:" + aid + ":" + e["input"]))
            if "param" in e:
                want.add(("param:" + e["param"], "par:" + mkey + ":" + e["param"]))
            if "ref" in e:
                want.add(("ref:" + e["ref"], "calc:" + aid + ":" + e["ref"]))
            stack.extend(e.get("args") or [])
        if src not in ids:
            continue
        have = {(e.get("slot"), e.get("to")) for e in lin.get("edges") or [] if e.get("from") == src}
        have_list = [(e.get("slot"), e.get("to")) for e in lin.get("edges") or [] if e.get("from") == src]
        if have != want or len(have_list) != len(want):
            return "FAIL"
    return "PASS"


def version_links(known):
    ids = {k.get("methodology_version") for k in known}
    for k in known:
        sup = k.get("supersedes")
        if "supersedes" not in k or (sup is not None and (sup not in ids or sup == k.get("methodology_version"))):
            return "FAIL"
    nxt = {k.get("methodology_version"): k.get("supersedes") for k in known}
    for k in known:
        seen, x = set(), k.get("methodology_version")
        while x is not None and x in nxt:
            if x in seen:
                return "FAIL"
            seen.add(x)
            x = nxt[x]
    return "PASS"


def version_times(ev, created):
    for d in ev.get("versions") or []:
        prev = None
        for x in d.get("versions") or []:
            t = iso_ms(x.get("at"))
            if t is None or (prev is not None and t < prev) or (created is not None and t > created):
                return "FAIL"
            prev = t
    return "PASS"


def statement_problems(st, credit, reg, rec):
    problems, retired = [], False
    entries = st.get("entries") if isinstance(st.get("entries"), list) else []
    if st.get("registry_id") != reg.get("registry_id"):
        problems.append("OTHER_REGISTRY")
    e = next((x for x in entries if x.get("registry_reference") == reg.get("registry_reference")), None)
    if e is None:
        problems.append("ENTRY_MISSING")
    else:
        if e.get("credit_id") != credit.get("credit_id"):
            problems.append("OTHER_CREDIT")
        if str(e.get("quantity")) != str(reg.get("issued_quantity")):
            problems.append("QUANTITY")
        if e.get("status") == "RETIRED" and credit.get("state") != "RETIRED":
            problems.append("RETIRED")
            retired = True
        elif e.get("status") != "RETIRED" and credit.get("state") == "RETIRED":
            problems.append("NOT_RETIRED")
        if e.get("holder_tenant") != credit.get("holder_tenant"):
            problems.append("HOLDER")
    if len([x for x in entries if x.get("credit_id") == credit.get("credit_id")]) > 1:
        problems.append("TWO_ENTRIES")
    runs = rec.get("runs") if isinstance(rec.get("runs"), list) else []
    run = next((r for r in runs if r.get("reconciliation_id") == rec.get("reconciled_by")), runs[-1] if runs else None)
    as_of = st.get("as_of_ms")
    as_of_iso = ms_iso(as_of) if isinstance(as_of, int) and not isinstance(as_of, bool) else None
    if run:
        if hash_of(st) == run.get("statement_hash"):
            ra = iso_ms(run.get("run_at"))
            matched = run.get("matched")
            if run.get("as_of") != as_of_iso or run.get("source") != st.get("source") or not isinstance(matched, int) or isinstance(matched, bool) \
                    or matched < 0 or matched > len(entries) or ra is None or (isinstance(as_of, int) and ra < as_of):
                problems.append("RUN")
        elif run.get("as_of") == as_of_iso:
            problems.append("RECONCILED_STATEMENT_DIFFERS")
    return problems, retired


def main():
    payload = json.load(sys.stdin)
    json.dump([check(c["package"], c.get("context") or {}, c.get("given") or {}) for c in payload["cases"]], sys.stdout, sort_keys=True)


if __name__ == "__main__":
    main()
