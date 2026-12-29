# NaFT Market — Natural Fungible Token Market

"農業に、もう一つの収穫を。" (A second harvest for agriculture.)

[日本語](README.md) · [Demo guide (Japanese)](docs/DEMO_GUIDE.md) · [Documentation](#documentation) · [NaFT Core (dMRV research platform)](https://github.com/Takzin1/NaFT)

NaFT Market is a research project on market infrastructure that connects the environmental value produced by primary industries to trading, settlement and, eventually, revenue for producers.

The current prototype uses synthetic assets and simulated settlement units (SIM-USDC, SIM-JPYC, SIM-JPY). It tests how a market can verify the evidence behind an environmental claim, match orders, settle trades, and stop and resume trading when that evidence is revoked. P82 adds simulated revenue distribution to a cooperative and synthetic producers and simulated yen payouts; a revocation freezes only the affected asset's unpaid allocations ([P82_IMPLEMENTATION_REPORT](docs/P82_IMPLEMENTATION_REPORT.md), in Japanese). P83 and P84 add node-level control (method D): from NaFT Core's node-level change, the market decides per asset whether to stop, open a follow-up while trading continues, or continue, and four methods are compared on synthetic data ([P83_IMPLEMENTATION_REPORT](docs/P83_IMPLEMENTATION_REPORT.md), [P84_RESEARCH_REPORT](docs/P84_RESEARCH_REPORT.md), in Japanese).

## Status

This README describes the P83 development branch (`feat/p83-continuum-evidence-aware-market`, not merged), stacked on P82 ([PR #5](https://github.com/Takzin1/Natural-Fungible-Token-Market/pull/5)), P81.5 ([PR #4](https://github.com/Takzin1/Natural-Fungible-Token-Market/pull/4)) and P81 ([PR #3](https://github.com/Takzin1/Natural-Fungible-Token-Market/pull/3)), none of them merged. `main` still holds the earlier CLI prototype.

> Research sandbox. Only independently generated synthetic assets are traded, and settlement happens only in simulated units on an internal ledger. No real carbon credits, legal rights, real stablecoins, blockchain transactions or financial products are involved. There is no production settlement code path, and no environment variable can enable one.

## Screens

![Market overview: synthetic assets with evidence and trading status, and the research sandbox notice](docs/screenshots/01-market-overview.png)

![Demo flow in nine frames: listing, quote, fill and simulated settlement, evidence revocation, suspension, re-verification and resumption](docs/media/demo-flow.gif)

The animation is made of real screenshots taken by the browser end-to-end test. Each frame states the step and that assets are synthetic and settlement is simulated. The UI is in Japanese.

## Problem

Environmental value such as greenhouse-gas reduction or removal is produced on farms, grasslands and seaweed beds. The amount rests on measurement, reporting and verification (MRV) and on specific versions of methodologies and coefficients. Methodologies and coefficients are revised, and observations or human attestations can be replaced later.

When the evidence changes, a market has to decide what to do with assets that are already listed or traded. Without a record of which asset depends on which evidence package and methodology version, the only options are to halt everything, including unaffected assets, or to keep trading assets whose evidence no longer holds.

NaFT Market binds every asset to its evidence package and methodology version. Using the impact analysis exported by NaFT Core, it suspends only the affected assets. A suspended asset resumes after its successor evidence is verified and, where required, a person decides. Settled trades are never rewritten; they receive a risk notice.

The second problem is getting revenue back to producers, which needs evidence checks, trading, settlement and distribution to work as one chain. P81 implements trading and settlement in simulation, and P82 adds distribution to the cooperative and producers with simulated payouts.

## Users and use cases

Sandbox personas are selected from the user menu; there are no passwords and no identity checks.

| Persona (synthetic) | What they do | Screen |
| --- | --- | --- |
| Seller (producer cooperative) | Import and verify a NaFT evidence package, register a synthetic asset, list it | Seller |
| Buyer (food company, trading house) | Get a quote, place an order, check simulated settlement and holdings | Trade, Holdings |
| Risk officer | Decide on re-verification of suspended assets and on held settlements, with a recorded reason | Risk and audit |
| Market administrator | Relay NaFT Core change events, update pricing assumptions, halt the market | Risk and audit, Evidence impact (P83) |
| Cooperative distribution staff and approver (P82) | Register synthetic producers, draft and approve a distribution policy (creator and approver differ), follow payouts and adjustments | Distribution |
| Producers A–C (P82) | See their own allocations, payout dates, hold reasons and the calculation basis | Statement |
| Anyone (P84) | Read the committed A–D measurements; the market never acts on them | Research console |

Researchers can follow evidence lineage in the evidence screen and [EVIDENCE_GATEWAY](docs/EVIDENCE_GATEWAY.md). Finance readers can check ledger and settlement rules in [STABLECOIN_SETTLEMENT](docs/STABLECOIN_SETTLEMENT.md) and [LEGAL_AND_COMPLIANCE_BOUNDARIES](docs/LEGAL_AND_COMPLIANCE_BOUNDARIES.md). Engineers can start with [ARCHITECTURE](docs/ARCHITECTURE.md) and [TEST_REPORT](docs/TEST_REPORT.md). These documents are in Japanese.

## What works today

Each feature below is covered by automated tests.

| Feature | Details |
| --- | --- |
| Evidence import | NaFT Core Compiler Package Envelopes and BlueCarbon Bridge v1 receipts. Checks: SHA-256 of canonical JSON, an independently pinned expected hash and source commit, methodology version, evidence manifest, provenance graph, binding of human decisions, successor lineage |
| Synthetic asset registry | Separate identifier kinds and independent state axes (certification, registry, rights, retirement, evidence, market, double counting). Quantities are declared by the registrant, never derived from research estimates. One active asset per research claim |
| Trading | Per-asset order books with price-time priority limit orders, partial fills only for divisible lots, self-trade prevention, reservations, cancellation, market halt |
| Simulated settlement | Delivery versus payment through per-settlement clearing accounts on a double-entry ledger; fees, failures and retries, idempotency keys, hold and unwind |
| Pricing | BigInt fixed point, no floating point in amounts. FX and peg values are assumptions with expiry and confidence; stale or anomalous values stop new orders and settlement |
| Evidence changes | Affected assets are found from NaFT impact classification and provenance graphs and suspended alone; open orders are cancelled and unsettled trades held. An unknown scope or a gap in the event sequence suspends all assets from that source |
| Records and recovery | Every command, including rejections, goes to a hash-chained audit log and an fsync'ed append-only journal that is replayed and compared on start. After a SIGKILL the server restarts without losing acknowledged commands |
| Producer distribution (P82) | Shares declared by the cooperative and approved by a different person; BigInt largest remainder; gross = market fee + seller receipt and seller receipt = MRV cost + coop fee + holdback + rounding + Σ allocations, exact to the minor unit; freeze on revocation, restore on resume; corrections and delisting as new records |
| Simulated yen payouts (P82) | Yen ledger, bank-transfer workflow simulation (assumed 15:00 JST cutoff, synthetic business-day calendar, T+0/T+1, arrival notice, recall, retry), simulated tokens. No bank or chain connection |
| Node-level control (P83) | From NaFT Core's node-level change (`eiApplyChange`), decide per asset: stop, open a follow-up while trading continues, or continue. Each decision records the dependency path from the evidence to the asset, what actually changed, and the epoch before and after. A sequence gap or an incomplete analysis stops without narrowing the scope |
| Epoch fencing (P83) | Quotes, orders, settlements, payouts and human decisions record the evidence epoch they are based on. Orders on a pre-stop quote are refused; settlements matched before a stop are held |
| Signatures and snapshots (P83) | Ed25519 signatures on NaFT events with key registration, rotation and revocation; checkpoints recorded in the journal and recovery from snapshots |
| Research experiments (P84) | A–D comparison, scaling up to 100,000 claims, TLA+ model checking, a simulator of external settlement finality (no transfers), recovery timing |
| API and UI | 76 HTTP routes (34 of them change state) with an OpenAPI document, and eleven Japanese screens |

A matching hash shows that the imported bytes equal an independently pinned value. It does not prove that observations are authentic, scientifically valid or backed by legal rights.

## Relationship to NaFT Core

[NaFT Core](https://github.com/Takzin1/NaFT) is an independent dMRV research platform. It manages the evidence behind environmental claims, keeps methodology history, and identifies which claims need re-verification and why. NaFT Market does not load NaFT Core code at runtime; it reads files that NaFT Core exports (an evidence bundle and trusted pins). The P83 node-level changes also arrive as a file (`fixtures/naft/node-delta-bundle.synthetic.json`) written from a NaFT Core checkout by `scripts/research/naft-node-delta-export.mjs`. Only the research experiments in `scripts/research/` load a NaFT Core checkout at the pinned commit `28c5edc`. NaFT Core itself is not modified. The export script is in [NaFT PR #136](https://github.com/Takzin1/NaFT/pull/136) (not merged). Research estimates, kept as `calculation.result = null` in NaFT Core, are never used for market quantities or prices.

## PROJECT VERITAS Phase I

The VERITAS branch (`feat/veritas-phase1-integrated-assurance`, started from PR #10's head `10eab8c`, not merged) makes rights records, signing keys and buyer verification checkable without the market's code. All data is synthetic. A PASS from the verifier is not a purchase decision, a certification, a registry holding or a legal right; a person decides.

| Part | What it adds |
| --- | --- |
| Rights assurance (Gate B) | Ten record layers computed separately; separate double issuance, double counting and double transfer checks that return UNKNOWN when the data does not decide; registry reconciliation v2 with statement handling and finding fingerprints; fenced execution v5, which binds approvals to the record revision (opt-in; the default stays v4) |
| Trust (Gate C) | Five trust domains, keys registered and rotated with anchor certificates, a hash-chained key history, signing-time status (unverified without a trusted external timestamp), signed checkpoints |
| Buyer Verification v3 (Gate D) | Seven dimensions and market eligibility from the package and the buyer's own material; detects 815 of 902 re-signed single-value changes (v2: 781); a Python checker agrees on 914 cases |
| Re-verification (Gate E) | Four methods compared on synthetic programs up to 1,000,000 items. No method missed a needed hold, but the adaptive method was slower than full recomputation in some conditions |
| Buyer decision material (Gate F) | A screen tab and eight scenarios with questions for a person; the decision field stays undecided |
| TLA+ models (Gate G) | Rights and keys models. They were run only with a TLC jar whose authenticity is not confirmed, so they are not counted as formal verification |
| Judge demo (Gate H) | `npm run demo:veritas:check` runs a copied offline verifier on the 11 stored packages in `examples/veritas-buyer-packages/` and requires the stored reports |

Start with the [implementation report](docs/veritas/PROJECT_VERITAS_IMPLEMENTATION_REPORT.md) (in Japanese); the decisions left to the owner are in its chapter 7.

## Architecture

```mermaid
flowchart LR
  subgraph Web["Browser (apps/market-web)"]
    UI["Eleven screens<br/>display text in messages-ja.js"]
  end
  subgraph Api["HTTP API (apps/market-api)"]
    SRV["server.mjs<br/>Host and Origin checks, sessions,<br/>roles, body validation, rate limits"]
  end
  subgraph Core["MarketService (packages/market-core)"]
    EXE["execute()<br/>role → validation → handler → audit → journal"]
  end
  subgraph Eng["Engines (packages)"]
    E1["registry / evidence-gateway"]
    E2["matching / ledger / settlement"]
    E3["pricing / risk"]
  end
  J[("journal.jsonl<br/>hash chain, fsync")]
  N["NaFT Core (separate repository)"]
  UI -- "JSON, bearer token" --> SRV --> EXE --> Eng
  EXE --> J
  N -. "evidence bundle and trusted pins (files)" .-> E1
```

Evidence flow, settlement and state diagrams are in [ARCHITECTURE](docs/ARCHITECTURE.md).

## Quick start

No dependencies, no `npm install`, no API keys.

| Node.js | Status |
| --- | --- |
| 22, 24 | Recommended (LTS); tested locally and in CI |
| 20 | Tested locally and in CI; end of life since April 2026, not recommended |

```sh
npm test                 # unit, integration, security, race and recovery tests
npm start                # http://127.0.0.1:8790/ (journal in .nftm-data/)
npm run start:memory     # in-memory, fresh state on every start
npm run test:e2e         # browser E2E (needs Playwright and Chromium; prints SKIPPED otherwise)
npm run bench:quick      # benchmark correctness gates only
npm run bench:p82:quick  # P82 distribution benchmark gates only (measurements: npm run bench:p82)
npm run demo:reviewer    # the five reviewer-demo scenarios in a browser (needs Playwright and Chromium)
npm run research:quick   # scaling experiment, small sizes, correctness gates only
npm run formal           # TLA+ quick tier (needs Java and the TLC jar; see RESEARCH_REPRODUCIBILITY)
npm run demo             # pre-P81 CLI demo, kept for compatibility
npm run demo:connected   # pre-P81 NaFT BlueCarbon demo, kept for compatibility
npm run demo:veritas:check   # PROJECT VERITAS: re-run the copied offline verifier on the stored synthetic packages
npm run research:veritas:poc # PROJECT VERITAS: PoC quantities measured on synthetic data
```

For the E2E run, install Playwright outside the repository dependencies: `npm install --no-save playwright@1.63.0 && npx playwright install chromium`.

## Quality, tests and benchmarks

| Check | Result | Conditions |
| --- | --- | --- |
| `npm test` | 383 of 383 pass (312 after the environmental value work, 6 contract tests for the PR #9 buyer package added by PROJECT VERITAS Gate A, 23 rights assurance and fencing tests added by Gate B, 16 trust infrastructure tests added by Gate C, 12 Buyer Verification v3 tests added by Gate D, 6 adaptive re-verification tests added by Gate E, 4 buyer decision scenario tests added by Gate F, 1 registry redelivery test added by Gate G, 1 judge demo test and 2 notebook and PoC tests added by Gate H; see [TEST_REPORT](docs/TEST_REPORT.md)) | Node.js 20.20.2, 22.23.5 and 24.24.0 (local, 2026-12-29) |
| Python oracle for distribution | 1,503 cases agree with the JavaScript engine | Python 3 `fractions` |
| Python oracle for P84 | Ground-truth labels and every reported confusion matrix are recounted and agree | Python 3 standard library |
| `npm run test:e2e` | 16 of 16 P81 steps, 13 of 13 P82 steps, 7 of 7 reviewer-demo checks, 7 of 7 institutional steps, 13 of 13 settlement-center steps, 10 of 10 environmental value steps and 7 of 7 buyer decision steps pass (local, 2026-12-29) | Chromium (Playwright 1.63.0), desktop, 375 px and 390 px widths |
| `npm run formal`, `formal:all` | 22 and 23 checks, all as expected (local, 2026-12-07) | TLC 1.8.0, OpenJDK 21 |
| `npm run formal:rights:all`, `formal:keys` (PROJECT VERITAS Gate G) | Not run with the pinned jar: the v1.8.0 release no longer serves a jar with the pinned SHA-256, and the runner refuses the one it serves. With the v1.7.4 jar, whose authenticity is not confirmed, 28 of 28 rights checks and 14 of 14 key checks were as expected (local, 2026-12-29). This is not counted as a formal verification success; see [FORMAL_VERIFICATION_REPORT](docs/veritas/FORMAL_VERIFICATION_REPORT.md) | TLC 1.7.4 (authenticity not confirmed), OpenJDK 21 |
| GitHub Actions | Tests, E2E, quick research gates and the TLA+ quick tier run on every PR; results are on the PR page | Node 20, 22, 24 |

The E2E also checks text contrast (WCAG AA), the 375 px layout and visible keyboard focus. Firefox, Safari, real phones and screen readers are not tested.

Benchmarks use synthetic data on one cloud VM (Intel Xeon 2.30 GHz, 4 vCPUs, Node.js 22.23.4), five runs in fresh processes. They are not claims about production throughput or real-world effects.

| Measurement | Median (range over 5 runs) |
| --- | --- |
| Import and register 10,000 synthetic assets | 1,774 ms (1,637–1,889) |
| One fill with simulated settlement, 10,000 assets (p50) | 0.089 ms (0.088–0.096) |
| Revocation event to the next order being refused (HTTP, p50) | 2.16 ms (1.47–2.31) |
| 5,000 concurrent requests | 2,761 req/s (2,439–4,115); ledger conservation, no negative balances, valid audit chain |

P84 A–D comparison (synthetic claims from NaFT Core `28c5edc`, 1,000 claims, 31 scenarios, 23,250 decisions):

| Method | Stopped decisions | Missed | Over-stopped |
| --- | ---: | ---: | ---: |
| A: halt everything | 23,250 | 0 | 18,899 |
| B: full re-validation | 4,351 | 0 | 0 |
| C: claim level (P81, P82) | 6,684 | 0 | 2,333 |
| D: node level (P83) | 4,351 | 0 | 0 |

D turned the 2,333 provenance-only changes that C stopped into follow-ups that keep trading. When 100 % of the claims changed, D's analysis took longer than B. These are results on synthetic data, not effects in a real scheme ([BASELINE_COMPARISON](docs/BASELINE_COMPARISON.md), [SCALABILITY_REPORT](docs/SCALABILITY_REPORT.md)).

## Not implemented and limits

| Item | Status |
| --- | --- |
| Offset of recovery claims, period-based distribution, automatic holdback release, invoice fields | Not implemented (distribution is per trade; recovery claims are records only) |
| Real bank transfers, official holiday data | Not implemented (payouts are simulated; the calendar is synthetic and unverified) |
| Connecting the external-finality simulator to market settlement | Not implemented; the simulator (`adapters/stablecoin/external-settlement-sim.mjs`) runs on its own |
| Mandatory epoch check on human decisions | Not implemented; when `expected_epoch` is omitted, it is not checked |
| Live link to NaFT Core | Not implemented; offline files only |
| Independent distribution of trusted pins | Not implemented; demo pins come from the same export as the bundle |
| Testnet settlement | Not implemented; the adapter only has gates and an empty allowlist |
| Identity checks, real authentication, custody, certified registries | Out of scope for the research sandbox |
| Multiple writer processes | Not implemented; one process writes one journal (snapshots were added in P83) |

| | Real environmental-asset trading | NaFT Market (research sandbox) |
| --- | --- | --- |
| Assets | Certified credits issued on a registry | Synthetic assets, always "not certified" |
| Settlement | Bank transfers, real electronic payment instruments | Simulated units on an internal ledger; producer payouts are simulated too |
| Rights | Transfer of legal rights | Mock confirmation by a synthetic registry |
| Participants | Identity and sanctions checks | Sandbox persona selection only |
| Regulation | May fall under payment and financial regulation | Research prototype that moves no real value |

## Documentation

All documents in `docs/` are in Japanese. Start with [ARCHITECTURE](docs/ARCHITECTURE.md), [P81_IMPLEMENTATION_REPORT](docs/P81_IMPLEMENTATION_REPORT.md), [TEST_REPORT](docs/TEST_REPORT.md), [BENCHMARK_REPORT](docs/BENCHMARK_REPORT.md), [CODE_AUDIT_P81](docs/CODE_AUDIT_P81.md), [SECURITY_MODEL](docs/SECURITY_MODEL.md), [LEGAL_AND_COMPLIANCE_BOUNDARIES](docs/LEGAL_AND_COMPLIANCE_BOUNDARIES.md) and [P82_PLAN](docs/P82_PLAN.md). P82: [P82_IMPLEMENTATION_REPORT](docs/P82_IMPLEMENTATION_REPORT.md), [PRODUCER_DISTRIBUTION_ENGINE](docs/PRODUCER_DISTRIBUTION_ENGINE.md), [JAPAN_NATIVE_SETTLEMENT](docs/JAPAN_NATIVE_SETTLEMENT.md), [P82_SECURITY_AND_INVARIANTS](docs/P82_SECURITY_AND_INVARIANTS.md), [P82_BENCHMARK_REPORT](docs/P82_BENCHMARK_REPORT.md), [P82_DEMO_GUIDE](docs/P82_DEMO_GUIDE.md), [MITOU_ADVANCED_2027_RESEARCH_PLAN](docs/MITOU_ADVANCED_2027_RESEARCH_PLAN.md), [RELATED_WORK_AND_NOVELTY](docs/RELATED_WORK_AND_NOVELTY.md), [CLAIMS_EVIDENCE_MATRIX](docs/CLAIMS_EVIDENCE_MATRIX.md), [RESEARCH_REPRODUCIBILITY](docs/RESEARCH_REPRODUCIBILITY.md). P83 and P84: [P83_IMPLEMENTATION_REPORT](docs/P83_IMPLEMENTATION_REPORT.md), [P84_RESEARCH_REPORT](docs/P84_RESEARCH_REPORT.md), [EVIDENCE_DEPENDENCY_GRAPH](docs/EVIDENCE_DEPENDENCY_GRAPH.md), [EVIDENCE_AWARE_CONTROL_ENGINE](docs/EVIDENCE_AWARE_CONTROL_ENGINE.md), [INCREMENTAL_IMPACT_ANALYSIS](docs/INCREMENTAL_IMPACT_ANALYSIS.md), [TRANSACTION_FENCING](docs/TRANSACTION_FENCING.md), [SIGNED_EVIDENCE_TRANSPORT](docs/SIGNED_EVIDENCE_TRANSPORT.md), [BASELINE_COMPARISON](docs/BASELINE_COMPARISON.md), [SCALABILITY_REPORT](docs/SCALABILITY_REPORT.md), [FORMAL_VERIFICATION_REPORT](docs/FORMAL_VERIFICATION_REPORT.md), [MITOU_REVIEWER_DEMO](docs/MITOU_REVIEWER_DEMO.md) (with an English guide), [MITOU_ADVANCED_2027_PROPOSAL_DRAFT](docs/MITOU_ADVANCED_2027_PROPOSAL_DRAFT.md), [BACKGROUND_AND_FOREGROUND_IP](docs/BACKGROUND_AND_FOREGROUND_IP.md), [CUSTOMER_VALIDATION_PLAN](docs/CUSTOMER_VALIDATION_PLAN.md). PROJECT VERITAS: [PROJECT_VERITAS_IMPLEMENTATION_REPORT](docs/veritas/PROJECT_VERITAS_IMPLEMENTATION_REPORT.md), [RIGHTS_ASSURANCE_MODEL](docs/veritas/RIGHTS_ASSURANCE_MODEL.md), [CRYPTOGRAPHIC_TRUST_MODEL](docs/veritas/CRYPTOGRAPHIC_TRUST_MODEL.md), [BUYER_VERIFICATION_V3](docs/veritas/BUYER_VERIFICATION_V3.md), [THREAT_MODEL](docs/veritas/THREAT_MODEL.md), [FORMAL_VERIFICATION_REPORT](docs/veritas/FORMAL_VERIFICATION_REPORT.md), [BENCHMARK_REPORT](docs/veritas/BENCHMARK_REPORT.md), [RESEARCH_NOVELTY_MATRIX](docs/veritas/RESEARCH_NOVELTY_MATRIX.md), [CLAIMS_EVIDENCE_MATRIX](docs/veritas/CLAIMS_EVIDENCE_MATRIX.md), [CUSTOMER_POC_PROTOCOL](docs/veritas/CUSTOMER_POC_PROTOCOL.md), [MITOU_ADVANCED_SPRING_2027_RESEARCH_PLAN](docs/veritas/MITOU_ADVANCED_SPRING_2027_RESEARCH_PLAN.md), and the executed [notebook 07](notebooks/07_VERITAS_Phase_I.ipynb). The API is described in [openapi.json](docs/openapi.json).

## License and related repositories

**No LICENSE file is provided intentionally.** Public visibility on GitHub does **not** mean open-source licensing. No general permission to copy, redistribute, modify or sell NFTM source code is granted by this repository. GitHub's Terms of Service still govern platform features such as viewing and forking.

NaFT upstream is separately licensed (MIT). `fixtures/naft/` contains synthetic files generated by NaFT Core; the NaFT MIT notice is preserved in [NOTICE.md](NOTICE.md). No NaFT source code is vendored.

Third-party data and methodology rights require separate checks.

This repository is a research prototype, not legal, investment or environmental certification advice.

`.claude/skills/yomiyasu/` is a copy of [nanaism/yomiyasu](https://github.com/nanaism/yomiyasu) (MIT) with its licence files.

Related: [NaFT Core](https://github.com/Takzin1/NaFT), [NaFT_BlueCarbon_MRV_Edition](https://github.com/Takzin1/NaFT_BlueCarbon_MRV_Edition), [NaFT-IEEE_Climate_Hackathon_Edition](https://github.com/Takzin1/NaFT-IEEE_Climate_Hackathon_Edition).
