# Roadmap — market sandbox first, production only after legal and security review

| Item | Details |
| --- | --- |
| Readers | Reviewers, partners and contributors planning the next phases |
| Purpose | What is done, what comes next in research, and what waits for legal and security review |
| Verified by | Items marked done are covered by the tests in [TEST_REPORT](TEST_REPORT.md); planned items are not implemented |

## Done in P81 (research sandbox)

- [x] Market-first architecture (`apps/`, `packages/`, `adapters/`), with the old `src/` kept as a compatibility layer.
- [x] Environmental asset registry with separated identifiers and independent state axes, plus a double-counting guard.
- [x] Evidence Gateway for NaFT Compiler Package Envelopes and BlueCarbon Bridge v1, with pins, source commit, lineage and redaction.
- [x] Persistent market engine: limit orders, price-time priority, partial fills on divisible lots, cancellation, STP, reservations, halt, journal replay.
- [x] Simulated stablecoin settlement: double-entry ledger, DvP clearing, fees, failures and retries, idempotency, hold and unwind.
- [x] Testnet adapter gates. The allowlist is empty and the adapter is disabled.
- [x] Pricing on BigInt fixed point, with assumption feeds and a health-based halt.
- [x] Evidence-aware risk engine driven by NaFT impact analysis, with a human re-verification flow.
- [x] HTTP API, OpenAPI, web UI, browser E2E, security and concurrency tests, benchmarks A–D.

## Done in the P81 quality pass (PR #3)

- [x] CI on Node 20/22/24 plus browser E2E (all green on `bd95240`).
- [x] Code audit of state changes, double-entry ledger, DvP, idempotency and journal ([CODE_AUDIT_P81](CODE_AUDIT_P81.md)). Ten findings fixed, each with a test that failed before the fix.
- [x] Crash recovery: SIGKILL under load, stale-lock takeover, torn-tail quarantine, and fail-stop on append failure.
- [x] Revocation versus fill and settlement races, with invariants checked after every operation.
- [x] Authorisation matrix derived from the route table, tenant isolation, and exact signature-window edges.
- [x] Japanese UI pass with measured contrast, target size and mobile layout checks; held-settlement console.
- [x] Benchmarks repeated five times in fresh processes, with conditions recorded.

## Done in P81.5 (documentation and Japanese UI wording)

- [x] README rewritten for first-time readers (Japanese) with an English README, four architecture diagrams and a demo animation made from E2E screenshots.
- [x] Technical documents revised with the yomiyasu skill; each states its readers, purpose, code and verification scope.
- [x] UI display text moved to `apps/market-web/messages-ja.js`, with stop reasons and next steps for users. Internal codes and APIs are unchanged.
- [x] `npm run lint:ja`: report-only Japanese writing check.

## Done in P82 (simulated producer distribution and Japan-native payouts)

- [x] Pure BigInt distribution engine (declared bps, deductions rounded down, largest remainder with ties by producer_ref, exact conservation) and an independent Python `fractions` oracle (1,503 cases agree).
- [x] Distribution inside the settlement transaction; producers, versioned policies approved by a different person, allocations (ACCRUED, RELEASABLE, FROZEN, RELEASED, ADJUSTED), holdback, delisting adjustment and policy correction as new records, statements.
- [x] Revocation freezes only the affected asset's unpaid allocations and payouts; resume restores them. Ten scenarios, random interleaving with invariants after every step, journal-prefix replay, fault injection and SIGKILL.
- [x] SIM-JPY, simulated rails (yen ledger, bank-transfer workflow, SIM-JPYC, SIM-USDC), a versioned synthetic business-day calendar, an assumed 15:00 JST cutoff, T+0/T+1, arrival notice, recall (組戻し), retry and hold.
- [x] Cooperative and producer screens, frozen allocations on the risk page, browser E2E of the 12-step demo, benchmarks at 100 / 1,000 / 10,000 producers. See [P82_IMPLEMENTATION_REPORT](P82_IMPLEMENTATION_REPORT.md).

## Next (research, no real value)

0. **Comparison experiments for the research plan** (whole-market halt, full re-verification, claim-level control, node-level control). See [MITOU_ADVANCED_2027_RESEARCH_PLAN](MITOU_ADVANCED_2027_RESEARCH_PLAN.md).
1. **Live NaFT link.** Run NaFT as a local service that signs and sequences impact events itself, with mTLS between hosts. Replace the offline bundle relay.
2. **NaFT node-level engine.** Feed `eiApplyChange` deltas (`SEMANTIC_CHANGE` / `PROVENANCE_ONLY` / `NO_OP`) instead of legacy `analyzeImpact`. This removes the stale-but-unchanged noise on the NaFT side.
3. **Market structure.** Add auctions for illiquid lots, IOC/FOK, an order-book data structure with O(log n) cancels, and per-organisation roles.
4. **Storage.** Add snapshots plus a journal tail for faster restarts, and evaluate an embedded transactional store. Multi-process remains out of scope until a replicated design is reviewed.
5. **Observability.** Add metrics, structured logs and alerting on invariant checks.
6. **Usability research.** Run sessions with farmers, buyers and verifiers on the Japanese UI.

## Only after funding, legal review and security review

- Integration with a real registry for certified credits only, synchronised with registry transfer and retirement.
- A real stablecoin testnet trial, only with explicit approval and an allowlist verified against issuer documentation.
- AML/KYC, a real authentication and authorization stack, KMS/HSM, external security audit and governance.

Conditions are listed in [LEGAL_AND_COMPLIANCE_BOUNDARIES](LEGAL_AND_COMPLIANCE_BOUNDARIES.md). This roadmap does not imply funding, timing, credit issuance or production readiness.
