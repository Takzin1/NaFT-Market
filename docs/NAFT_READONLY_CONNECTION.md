# NaFT → NFTM: Offline read-only connection (Bridge v1)

| Item | Details |
| --- | --- |
| Readers | Engineers and researchers connecting NaFT Core outputs to the market |
| Purpose | How NaFT outputs reach the market offline, what is checked, and what is not done |
| Code | `scripts/connect-naft.mjs`, `src/naft-receipt-adapter.mjs` (Bridge v1, unchanged), `adapters/naft-core/evidence-bundle.mjs`, `packages/evidence-gateway/gateway.mjs` (P81) |
| Verified by | `tests/naft-receipt-adapter.test.mjs`, `npm run demo:connected`, `tests/unit/engines.test.mjs`, `tests/unit/foundations.test.mjs` |

The first sections describe Bridge v1 as written before P81 and are kept as the historical record. The current state is in [Status after P81](#status-after-p81-2026-11-30).

## Scope

This adapter consumes the **actual published contract** of NaFT Core's BlueCarbon bridge receipt, `naft-edition-bridge-receipt/1`. It never copies the original evidence bytes or the NaFT implementation into NFTM. The `NaFT` and `NaFT_BlueCarbon_MRV_Edition` repositories remain untouched. This is an offline CLI connection, **not** live data synchronization or real market issuance.

## Production of a real upstream-generated *research* receipt

In three adjacent local directories:

```sh
# 1. In NaFT_BlueCarbon_MRV_Edition (Node.js 20+)
node src/cli.mjs > /tmp/bluecarbon-export.json

# 2. In NaFT (Node.js 20+)
node scripts/bridge-bluecarbon.mjs /tmp/bluecarbon-export.json > /tmp/naft-receipt.json

# 3. Inspect the published research receipt and pin its receipt_hash through an
#    independent, reviewed trust path. Do not automatically trust the unreviewed file.
#    Edit NFTM's local scenario JSON to use receipt.source_package_hash
#    as source.evidence_package_sha256; all mock assets are separately SYN-*.

# 4. In Natural-Fungible-Token-Market
node scripts/connect-naft.mjs /tmp/naft-receipt.json \
  ./examples/my-reviewed-scenario.json <independently-pinned-receipt_hash>
```

The pin is a SHA-256 of the receipt content **as reported by NaFT**, then checked against an independently selected expected hash. A self-hash or out-of-band pin alone is **not** a digital signature or proof that the publisher is authentic. In research, verify the source commit, input provenance, source package and delivery channel separately.

## Self-contained synthetic contract demo

`examples/naft-bridge-receipt.synthetic.json` is a **hand-generated schema-compatible test fixture**, not an output from NaFT Core's validation engine, and not third-party scientific data.

```sh
npm test
npm run demo:connected
```

## What is checked

- Exact receipt schema, source repository and supported methodology reference.
- Caller-pinned receipt digest, and deterministic JSON content digest.
- Four upstream replay markers `MATCH`, and explicit `false/null` scientific, registry and certification boundaries.
- Unique claim identifiers, valid hash forms, and capped request size.
- Explicit binding of `source_package_hash` to the market scenario input.
- Read-only audit context **without copying raw evidence**.

What it does **not** do: independently reproduce BlueCarbon science, attest origin, validate real-world rights, mint or sell actual credits, call APIs, process payments, or accept legal registry claims. The market still uses unrelated **synthetic entries** with `SYN-` serials. Research estimate amounts **never** increase market supply.

## Status after P81 (2026-11-30)

The items listed here as further work in Bridge v1 are now implemented in the market sandbox. The BlueCarbon receipt path above is unchanged.

- **Compiler Package Envelope adapter.** NaFT Core writes an offline bundle; the market verifies it in `packages/evidence-gateway` (see [EVIDENCE_GATEWAY](EVIDENCE_GATEWAY.md)).

  ```sh
  # In NaFT (branch with scripts/export-market-evidence.mjs, clean work tree)
  node scripts/export-market-evidence.mjs --claims 8 --out bundle.json --pins pins.json
  ```

  Review the pins through an independent channel, then load them into the market.
- **Pinned upstream compatibility.** `fixtures/naft/` was generated at NaFT commit `28c5edcb9b249eb37ac0351dbcaaea22a5259f0b`. The tests verify every envelope with the market's independently written checks.
- **Provenance staleness.** Stale, revoked or superseded packages make assets non-tradable. NaFT impact events suspend only dependent assets (see [RISK_ENGINE](RISK_ENGINE.md)).
- **User interface.** The sandbox UI is `apps/market-web`, served by `npm start`.

Still not done: live synchronisation with a running NaFT service, mutual authentication between hosts, and independent publisher signatures. The export script is on the NaFT branch `claude/confident-knuth-4zv6wi` ([NaFT PR #136](https://github.com/Takzin1/NaFT/pull/136), not merged); the demo pins in `fixtures/naft/` come from the same export run as the bundle, so they demonstrate the mechanism but are not an independent trust path.
