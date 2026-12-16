"""Independent offline verifier: Python CSV/JSON and Fraction; OpenSSL Ed25519."""
import argparse
from base64 import b64decode, b64encode
from datetime import date
from hashlib import sha256
import csv
import io
import json
from pathlib import Path
import re
import subprocess
import sys
from tempfile import TemporaryDirectory

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "valuation"))
from oracle import evaluate

ARTIFACTS = ("raw_csv", "source", "mapping", "repairs", "normalized", "methodology", "buyer_pack", "valuation")
FIELDS = ("lot_id", "quantity_tco2e", "price_jpy_per_t", "probability_bps", "fee_bps", "cost_jpy", "as_of")
UNITS = {"quantity_tco2e": "tCO2e", "price_jpy_per_t": "JPY/tCO2e", "probability_bps": "bps", "fee_bps": "bps", "cost_jpy": "JPY"}
HEX = re.compile("[0-9a-f]{64}")
LOT = re.compile("SYN-[A-Z0-9-]{1,72}")
METHOD = "NAFT-SYNTHETIC@1"
VERSION = "1.0.0"


def need(predicate, code):
    if not predicate:
        raise ValueError(code)


def sha(data):
    return sha256(data).hexdigest()


def canonical(x):
    if x is None or isinstance(x, (bool, str)):
        return json.dumps(x, ensure_ascii=False, separators=(",", ":"))
    if type(x) is int:
        need(abs(x) <= 9007199254740991, "CANONICAL_INTEGER_REQUIRED")
        return str(x)
    if isinstance(x, list):
        return "[" + ",".join(map(canonical, x)) + "]"
    need(isinstance(x, dict), "CANONICAL_TYPE")
    keys = sorted(x, key=lambda key: key.encode("utf-16-be"))
    return "{" + ",".join(canonical(key) + ":" + canonical(x[key]) for key in keys) + "}"


def encoded(x):
    return canonical(x).encode("utf-8")


def legacy_json(x):
    return json.dumps(x, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def strict_json(data):
    def pairs(items):
        result = dict(items)
        need(len(result) == len(items), "DUPLICATE_JSON_KEY")
        return result
    return json.loads(data.decode("utf-8-sig"), object_pairs_hook=pairs,
                      parse_constant=lambda _: (_ for _ in ()).throw(ValueError("JSON_NONFINITE")))


def keys(obj, fields):
    return isinstance(obj, dict) and set(obj) == set(fields)


def iso_day(x):
    return isinstance(x, str) and date.fromisoformat(x).isoformat() == x


def authenticate(envelope, anchor):
    need(keys(envelope, ("manifest", "signature")), "ENVELOPE_SCHEMA")
    m, s = envelope["manifest"], envelope["signature"]
    need(keys(m, ("schema", "issuer_id", "issued_on", "lot_id", "version", "previous_manifest_sha256", "row",
                  "source_kind", "price_kind", "result_kind", "artifacts")) and
         m["schema"] == "naft-evidence-manifest/2" and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,95}", m["issuer_id"]) and
         iso_day(m["issued_on"]) and LOT.fullmatch(m["lot_id"]) and type(m["version"]) is int and m["version"] >= 1 and
         type(m["row"]) is int and m["row"] >= 2 and (m["previous_manifest_sha256"] is None if m["version"] == 1
         else HEX.fullmatch(m["previous_manifest_sha256"])) and m["source_kind"] == "SYNTHETIC_INPUT" and
         m["price_kind"] == "RESEARCH_ASSUMPTION" and m["result_kind"] == "HYPOTHETICAL_ESTIMATE" and keys(m["artifacts"], ARTIFACTS),
         "MANIFEST_SCHEMA")
    return verify_signature(m, s, anchor)


def verify_signature(m, s, anchor):
    """Check the independently pinned message. Caller must validate its schema."""
    need(keys(s, ("algorithm", "value", "key_sha256")) and s["algorithm"] == "Ed25519" and HEX.fullmatch(s["key_sha256"]),
         "SIGNATURE_SCHEMA")
    need(keys(anchor, ("schema", "issuer_id", "key_sha256", "spki_base64", "manifest_sha256"))
         and anchor["schema"] == "naft-evidence-trust-anchor/1" and anchor["issuer_id"] == m["issuer_id"]
         and anchor["key_sha256"] == s["key_sha256"], "TRUST_ANCHOR_REQUIRED")
    payload = encoded(m)
    need(sha(payload) == anchor["manifest_sha256"], "MANIFEST_PIN_MISMATCH")
    key, signature = b64decode(anchor["spki_base64"], validate=True), b64decode(s["value"], validate=True)
    need(b64encode(key).decode() == anchor["spki_base64"] and b64encode(signature).decode() == s["value"], "BASE64_INVALID")
    # DER SPKI prefix for id-Ed25519, with a 32-byte public key.
    need(key.startswith(bytes.fromhex("302a300506032b6570032100")) and len(key) == 44 and sha(key) == anchor["key_sha256"],
         "KEY_PIN_MISMATCH")
    need(len(signature) == 64, "SIGNATURE_MISMATCH")
    with TemporaryDirectory(prefix="naft-verify-") as tmp:
        root = Path(tmp)
        for name, data in (("key", key), ("payload", payload), ("sig", signature)):
            (root / name).write_bytes(data)
        proc = subprocess.run(["openssl", "pkeyutl", "-verify", "-pubin", "-keyform", "DER", "-inkey", str(root / "key"),
                               "-rawin", "-in", str(root / "payload"), "-sigfile", str(root / "sig")],
                              capture_output=True, timeout=10, check=False)
        need(proc.returncode == 0, "SIGNATURE_MISMATCH")
    return m


def normalize_row(artifacts, physical_line):
    raw = artifacts["raw_csv"]
    source = strict_json(artifacts["source"])
    mapping = strict_json(artifacts["mapping"])
    rights = source["rights"]
    need(source["source_id"] == "synthetic-lot-v1" and iso_day(source["acquired_on"]) and
         all(isinstance(source[k], str) and source[k].strip() for k in ("origin", "provider", "data_version")) and
         rights["use"] == rights["redistribution"] == "ALLOWED" and rights["terms"].strip(), "SOURCE_RIGHTS_UNCONFIRMED")
    reader = csv.reader(io.StringIO(raw.decode("utf-8-sig").replace("\r\n", "\n"), newline=""), strict=True)
    header = next(reader)
    cols, unit_rules = mapping["columns"], mapping["units"]["fields"]
    need(all(header) and len(set(header)) == len(header) and keys(cols, FIELDS) and len(set(cols.values())) == len(FIELDS)
         and keys(unit_rules, UNITS) and mapping["version"].strip() and mapping["units"]["version"].strip(), "MAPPING_CONFIG")
    unit_columns = [rule["column"] for rule in unit_rules.values() if "column" in rule]
    rights_column = mapping.get("rights_column")
    need(all(column in header for column in list(cols.values()) + unit_columns + ([rights_column] if rights_column else []))
         and all(column not in cols.values() for column in unit_columns + ([rights_column] if rights_column else []))
         and all(unit_rules[k]["value"] == value for k, value in UNITS.items()), "UNIT_CONFIG")
    while True:
        start = reader.line_num + 1
        cells = next(reader, None)
        if cells is None or start > physical_line:
            raise ValueError("ROW_NOT_FOUND")
        if start == physical_line:
            break
    values = dict(zip(header, cells))
    repair = None
    if artifacts["repairs"] is not None:
        patch = strict_json(artifacts["repairs"])
        need(patch["raw_sha256"] == sha(raw) and patch["mapping_sha256"] == sha(artifacts["mapping"]), "REPAIR_BINDING_MISMATCH")
        matches = [item["cells"] for item in patch["rows"] if item["line"] == physical_line]
        need(len(matches) <= 1, "REPAIR_ROW_INVALID")
        if matches:
            repair = matches[0]
            need(all(key in header and key != rights_column and isinstance(val, str) for key, val in repair.items()), "REPAIR_ROW_INVALID")
            values.update(repair)
    need(len(cells) == len(header) or repair is not None and len(cells) < len(header)
         or repair is not None and set(repair) == set(header), "CSV_FIELD_COUNT")
    need(not rights_column or values.get(rights_column) == "ALLOWED", "ROW_RIGHTS_UNCONFIRMED")
    need(all("column" not in rule or values.get(rule["column"]) == rule["value"] for rule in unit_rules.values()), "UNIT_MISMATCH")
    normalized = {field: values[cols[field]] for field in FIELDS}
    need(LOT.fullmatch(normalized["lot_id"]) and iso_day(normalized["as_of"]), "NORMALIZATION_MISMATCH")
    q = normalized["quantity_tco2e"]
    need(re.fullmatch(r"(0|[1-9][0-9]{0,14})(\.[0-9]{1,6})?", q), "QUANTITY_TCO2E")
    whole, _, fraction = q.partition(".")
    quantity_micro = int(whole) * 1_000_000 + int(fraction.ljust(6, "0"))
    need(quantity_micro > 0, "QUANTITY_POSITIVE")
    normalized["quantity_tco2e"] = q.rstrip("0").rstrip(".") if "." in q else q
    for field in ("price_jpy_per_t", "cost_jpy"):
        need(re.fullmatch(r"(0|[1-9][0-9]{0,17})", normalized[field]), "INVALID_JPY")
    for field in ("probability_bps", "fee_bps"):
        value = normalized[field]
        need(re.fullmatch(r"(0|[1-9][0-9]{0,4})", value) and int(value) <= 10000, "INVALID_BPS")
        normalized[field] = int(value)
    return normalized, str(quantity_micro)


def buyer_chain(pack, normalized, quantity_micro, result):
    receipt = pack["valuation_receipt"]
    scenario = {"quantity_micro": quantity_micro,
                **{k: normalized[k] for k in ("price_jpy_per_t", "probability_bps", "fee_bps", "cost_jpy")}}
    price = {"source": "NAFT_RESEARCH_ASSUMPTION", "synthetic": True, "as_of": normalized["as_of"], "value": normalized["price_jpy_per_t"]}
    units = {"quantity_micro": "micro_tCO2e", **{k: v for k, v in UNITS.items() if k != "quantity_tco2e"}}
    need(keys(pack, ("schema", "lot_id", "methodology", "formula_version", "units", "price_assumption", "evidence", "preview_input", "valuation_receipt"))
         and pack["schema"] == "naft-buyer-pack/1" and pack["lot_id"] == normalized["lot_id"]
         and pack["methodology"] == METHOD and pack["formula_version"] == receipt["formula_version"] == VERSION
         and pack["units"] == units and pack["price_assumption"] == price and receipt["scenario"] == scenario and receipt["result"] == result
         and receipt["schema"] == "naft-valuation-receipt/1" and receipt["quantity_kind"] == "SYNTHETIC_REGISTRY"
         and receipt["formal_certification"] is False and receipt["certified_tco2e"] is None
         and receipt["valuation_status"] == "HYPOTHETICAL_NOT_MARKET_QUOTE" and receipt["production_mint_authorized"] is False,
         "BUYER_VALUATION_MISMATCH")
    refs = {entry["ref"]: entry for entry in pack["evidence"]}
    need(len(pack["evidence"]) == len(refs) == 2 and set(refs) == {"synthetic/lot.json", "synthetic/manifest.json"}
         and all(sha(entry["content"].encode()) == entry["sha256"] for entry in refs.values()), "BUYER_EVIDENCE_MISMATCH")
    lot, manifest = refs["synthetic/lot.json"], refs["synthetic/manifest.json"]
    expected = {"serial": normalized["lot_id"], "denomination_tco2e": normalized["quantity_tco2e"], "registry_state": "MOCK_ISSUED",
                "custody": "MOCK_LOCKED", "duplicate_claim_flag": False}
    need(strict_json(lot["content"].encode()) == {**expected, "synthetic": True} and
         strict_json(manifest["content"].encode()) == {"schema": "naft-buyer-source-manifest/1", "lot_id": normalized["lot_id"],
             "methodology": METHOD, "evidence": [{"ref": "synthetic/lot.json", "sha256": lot["sha256"]}]}, "BUYER_EVIDENCE_BINDING_MISMATCH")
    preview = pack["preview_input"]
    need(preview["schema"] == "naft-tokenization-preview-input/1" and preview["mode"] == "SYNTHETIC_REGISTRY"
         and preview["formal_certification"] is False and preview["certified_tco2e"] is None
         and preview["registry_id"] == "NAFT-SYNTHETIC-REGISTRY" and preview["registry_permission"] == "SIMULATION_ONLY_NOT_LEGAL_CONSENT"
         and preview["source_package_hash"] == receipt["source_package_hash"] == manifest["sha256"]
         and preview["quote"] == {"price_per_unit_jpy": "0", "fee_bps": 0}
         and preview["items"] == [{**expected, "evidence_digest": lot["sha256"]}], "BUYER_PREVIEW_MISMATCH")
    need(sha(legacy_json({k: v for k, v in receipt.items() if k != "receipt_hash"})) == receipt["receipt_hash"], "BUYER_RECEIPT_HASH_MISMATCH")


def verify_bundle(root, anchor_path):
    envelope = strict_json((root / "manifest.json").read_bytes())
    anchor = strict_json(anchor_path.read_bytes())
    m = authenticate(envelope, anchor)
    objects = {}
    for kind, digest in m["artifacts"].items():
        if kind == "repairs" and digest is None:
            objects[kind] = None
            continue
        need(isinstance(digest, str) and HEX.fullmatch(digest), "OBJECT_HASH_INVALID")
        data = (root / "objects" / digest).read_bytes()
        need(sha(data) == digest, "OBJECT_MISMATCH:" + kind)
        objects[kind] = data
    method = strict_json(objects["methodology"])
    need(keys(method, ("schema", "methodology", "formula_version", "revision", "input_kind", "output_kind")) and
         method["schema"] == "naft-methodology-descriptor/1" and method["methodology"] == METHOD and method["formula_version"] == VERSION and
         re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,95}", method["revision"]) and method["input_kind"] == "SYNTHETIC_INPUT" and
         method["output_kind"] == "HYPOTHETICAL_ESTIMATE", "METHODOLOGY_UNSUPPORTED")
    normalized, quantity_micro = normalize_row(objects, m["row"])
    need(normalized["lot_id"] == m["lot_id"] and encoded(normalized) == objects["normalized"], "NORMALIZATION_MISMATCH")
    scenario = {**normalized, "quantity_micro": quantity_micro}
    result = evaluate(scenario)
    need(encoded(result) == objects["valuation"], "VALUATION_BINDING_MISMATCH")
    buyer_chain(strict_json(objects["buyer_pack"]), normalized, quantity_micro, result)
    return {"status": "REPRODUCED", "manifest_sha256": anchor["manifest_sha256"], "lot_id": m["lot_id"], "version": m["version"],
            "result": result, "python": "INDEPENDENT_FRACTION_AND_SOURCE_MATCH", "formal_certification": False, "market_quote": False}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bundle", type=Path)
    parser.add_argument("--anchor", type=Path, required=True)
    args = parser.parse_args()
    try:
        print(json.dumps(verify_bundle(args.bundle, args.anchor), ensure_ascii=False))
    except (ValueError, OSError, TypeError, AttributeError, KeyError, StopIteration, csv.Error, subprocess.SubprocessError) as error:
        print(json.dumps({"status": "REVIEW_REQUIRED", "reason": str(error)}), file=sys.stderr)
        sys.exit(1)
