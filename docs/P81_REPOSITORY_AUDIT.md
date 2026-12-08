# P81 Repository Audit (Phase 0)

| Item | Details |
| --- | --- |
| Readers | Reviewers who want the state of both repositories before P81 |
| Purpose | Historical record of the Phase 0 audit: rules found, code inventory, NaFT contracts used, issues and the resulting plan |
| Verified by | The commands and counts quoted below, as run on the audit date |

This document is kept as written at the time of the audit. Later changes are described in [P81_IMPLEMENTATION_REPORT](P81_IMPLEMENTATION_REPORT.md) and [CODE_AUDIT_P81](CODE_AUDIT_P81.md).

Audit date: 2026-11-30. Audited before any P81 change.

| Repository | Ref | State |
| --- | --- | --- |
| `Takzin1/Natural-Fungible-Token-Market` (NFTM) | `main` @ `a51566f` | Clean. `npm test`: **21 passed / 0 failed** (Node v22.23.4). `npm run demo` and `npm run demo:connected` succeed. |
| `Takzin1/NaFT` (dMRV Core) | `claude/confident-knuth-4zv6wi` @ `34564c1` (then `28c5edc`, see below) | `bash tests/run.sh` passes (4,424 Node assertions before the exporter was added). `main` and frozen references were not touched. |
| `Takzin1/NaFT_BlueCarbon_MRV_Edition`, `Takzin1/NaFT-IEEE_Climate_Hackathon_Edition` | not cloned | Referenced only through the published `naft-edition-bridge-receipt/1` contract and existing documentation. |

## 1. Repository rules found

- **NFTM `README.md`**: no `LICENSE` file *on purpose*; no NaFT source or datasets copied; research-only; no real orders, payments, tokens, custody or credits. **P81 keeps this licensing policy unchanged.** NaFT-generated synthetic fixtures added by P81 carry the NaFT MIT notice in `NOTICE.md`.
- **NFTM `docs/ARCHITECTURE.md` invariants** (kept and extended): research estimates never become issued credits; only `NFTM-SYNTHETIC-REGISTRY`; `SYN-` serials sold at most once; revoked/retired/unlocked/duplicate-claimed items cannot match; `real_orders_enabled` and `real_payments_enabled` stay false; conversion assumptions are user supplied; output reports zero real credits and no real stablecoin movement.
- **NaFT `AGENTS.md` / `LICENSE`**: no automatic certification, registry operations, financial operations or external APIs inside NaFT; `LICENSE` forbids implementing real payment processing, exchangeable tokens or certified-credit trading without prior legal review. **P81 therefore keeps all market, settlement and token logic out of NaFT.** The only NaFT change is an export script (`scripts/export-market-evidence.mjs`).

## 2. NFTM code inventory

| Item | Contract observed | Classification |
| --- | --- | --- |
| `quoteSimulatedStableUnits(priceJPY, jpyPerUSD, usdPerUnit)` | Whole JPY string → micro-units of a synthetic USD-pegged unit, BigInt, floor rounding, 4-dp assumption inputs | **Reused unchanged** (compatibility API); generalised by `packages/pricing-engine` |
| `runMarketScenario(input)` | One-shot, 1 unit per serial, `nftm-synthetic-market/1`, strict exact-key validation, synthetic registry gate, deterministic receipt SHA-256 | **Kept as compatibility layer**; replaced for the product by the persistent market engine |
| `inspectNaftReceipt(receipt, pin)` | `naft-edition-bridge-receipt/1` (BLUE_CARBON, schema 0.3.0), caller pin, canonical SHA-256 self-check, replay = MATCH, certification boundary false/null | **Reused unchanged** by `adapters/bluecarbon` |
| `connectNaftToMockMarket(receipt, scenario, pin)` | Binds receipt `source_package_hash` to the scenario; market trades unrelated `SYN-` entries | **Kept**; CLI `demo:connected` unchanged |
| `src/cli.mjs`, `scripts/connect-naft.mjs` | Offline CLIs | **Kept** |
| `tests/market.test.mjs`, `tests/naft-receipt-adapter.test.mjs` | 21 node:test cases | **Kept unchanged** as regression suite |
| Canonical JSON (`canonical()` in both modules) | Sorted keys, `JSON.stringify` primitives | Compatible with NaFT `canonicalize()` for JSON-parsed input (verified in P81 tests against NaFT-generated envelopes) |

Not present before P81: persistent state, order book, partial fills, cancellation, holdings, ledger, settlement, pricing sources, evidence gateway for compiler envelopes, risk engine, HTTP API, UI, authentication, concurrency control, benchmarks.

## 3. NaFT Core contracts used by NFTM

| Function / contract | Observed behaviour | Use in P81 |
| --- | --- | --- |
| `compileEvidence(input, pack, options)` | Pure; returns `{package_hash, document}` with `document.schema = 'naft-evidence-compiler-package-1'`, `formal_certification: false`, `calculation.result: null` | Called **inside NaFT** by the exporter only |
| Compiler Package Envelope (`exportCompilerPackage`, `exportCompilerRun`) | Canonical JSON string of `{package_hash, document}`; `package_hash = SHA-256(canonical(document))`; attested envelopes have `document.status = 'ATTESTED_RESEARCH_PACKAGE'` and the same hash rule | Verified independently by `packages/evidence-gateway` |
| `document.evidence_manifests[].manifest_hash` | SHA-256 of the manifest without `manifest_hash` | Re-checked by the gateway |
| `document.provenance_graph` / `provenance_graph_reference` | `naft-provenance-1`, edges dependency → dependent, reference = SHA-256(canonical graph); successors carry a `supersedes` edge from `package:<old hash>` | Re-checked; traversed for evidence → package dependency |
| `document.human_decisions[]` | `decision_hash = SHA-256(canonical {claim_id, run_id, exception_code, input_fingerprint, pack_hash, reviewer, reason, decision})` | Binding re-checked; reviewer identity cannot be verified by NFTM |
| `analyzeImpact(claims, change)` | Per Claim: `potentially_affected`, `requires_reverification`, `previous_package_stale`, `status`, successor | Run **inside NaFT** by the exporter; NFTM consumes the per-Claim classification |
| `compareMethodologyVersions`, `buildProvenanceGraph`, `traceDependents`, `packageCurrent` | Pure NaFT internals | **Not duplicated** in NFTM; their outputs arrive as data |
| `naft-edition-bridge-receipt/1` (BlueCarbon Bridge v1) | See `inspectNaftReceipt` | Compatible, unchanged |

Finding: `analyzeImpact` marks **every** Claim of a changed methodology as `previous_package_stale`, including Claims whose verification semantics do not change. P81 uses this distinction: semantic changes need a human decision before trading resumes; provenance-only changes resume automatically once a verified successor package is imported.

## 4. Issues found

1. NFTM tests run with `node --test tests/*.test.mjs`; nested test folders would not be picked up on Node 20. P81 adds `scripts/run-tests.mjs`.
2. `runMarketScenario` matches at the seller's limit price regardless of time priority and supports only one unit; kept for compatibility, documented as superseded.
3. NFTM had no NaFT Core compiler-envelope adapter (listed as future work in `docs/NAFT_READONLY_CONNECTION.md`). Implemented in P81.
4. NaFT `canonicalize()` maps `NaN` / `Infinity` to `null`; the gateway rejects non-finite numbers before hashing.

## 5. Plan derived from the audit

Market-first layers under `packages/`, `adapters/` and `apps/` (zero dependencies, ES modules, Node ≥ 20); the old `src/` modules stay as compatibility API. Persistence is an append-only, hash-chained command journal with deterministic replay and a single-writer lock (no new database dependency). Only independently generated synthetic assets trade; settlement is simulated (`SIM-USDC`, `SIM-JPYC`); the testnet adapter is interface-only and reports `UNAVAILABLE` without a verified allowlist; there is no production settlement code path.
