# NaFT — Trust Every Tonne
## Green Shift Hacks: buyer-verifiable evidence for sustainable agriculture

**Scope:** a research-only, synthetic demonstration of the buyer verification and ingestion workflow. No certified credits, real market prices, real transactions, registry access, or claimed measured emissions reductions.

### Problem
A buyer who receives a carbon-related estimate needs to understand its assumptions, evidence, units and methodology before relying on it. Rechecking disconnected documents can be difficult. NaFT explores a portable, machine-verifiable evidence pack that lets buyers replay the valuation offline and identify missing or inconsistent information.

### Run the demo
Node.js 22.16+ and Python 3; no dependencies, API keys or network required after checkout.

```sh
node greenshift/demo.mjs
node --test ingestion/test/ingest.test.mjs buyer/test/verify.test.mjs valuation/test/engine.test.mjs edge/test/worker.test.mjs
```

The demo imports one synthetic lot into a temporary local SQLite/content-addressed store, reads the generated buyer pack, checks it with the existing BigInt engine and independent Python Fraction oracle, and shows the result of missing evidence, modified bytes and a wrong methodology/formula version. Temporary files are removed. The verification checks data consistency, not truth, legal rights or purchase suitability.

### Interactive judge demo
```sh
node greenshift/server.mjs
```
Open http://127.0.0.1:8787. Five selectable scenarios run the actual verifier, with exact valuation replay, independent Python checks and English remediation. Download the actual evidence pack and full verification JSON. The interface accepts only fixed synthetic cases; it is a loopback-only local server, not a public deployment. The downloaded pack can be verified independently with `node buyer/cli.mjs /path/to/pack.json`.

### Architecture
Synthetic JSON/CSV → validation + deduplication → SHA-256 object storage + SQLite index → existing valuation receipt + buyer pack → offline verification and actionable review guidance.

### Development provenance and eligibility
The older NaFT dMRV core and IEEE research preview are pre-existing foundations, not claimed as newly built for this event. The valuation, edge, buyer and ingestion additions are documented in PRs #3–#6 (Dec 9–10, 2026). This demonstration layer is a separate contribution on top of PR #6. The repository has no blanket open-source license; the upstream NaFT and IEEE repositories are MIT-licensed as documented in the root README. No new license is granted here. Confirm organizer eligibility for prior self-authored code before submission. PR #2 is a separate, unintegrated testnet experiment and is not part of this demo.

### Expected benefit and limitations
The project aims to reduce friction in checking climate-related evidence and make sustainable procurement decisions more transparent. This is a hypothesis; no measured time savings, emissions reduction, field validation or commercial adoption is claimed. The lot and price assumptions are synthetic. The original input-to-pack link is retained in the local ingestion index, not fully portable in the current pack. An independently trusted original digest is required to detect a self-consistent replacement. Registry and market data access require separate permission. No production deployment.

Base: 253bb62247ae6c8570a9e408b2d608dbaae0275e.

### Submission materials
See [Devpost copy and checklist](SUBMISSION.md). The browser interface is a new demonstration contribution, not a claim that earlier components were built for this hackathon.
