# contracts/

Research mock contracts for DvP method D (`ONCHAIN_LOCAL`) of the NaFT Market sandbox. They run **only on an in-process EVM inside the test process** (`@ethereumjs/evm` `runCall`). There is no network, RPC client, deployment script, private key or signature anywhere in this directory.

Every contract is a **technical mock**:

- Tokens have no value and cannot be redeemed. They are not a stablecoin and are no claim on anyone.
- Holding a `MockCarbonAsset` token is not a right on any registry. It is not a certified credit and not an offset claim. `registryReference` is the hash of a synthetic registry record. `retire` burns mock units; it is not a registry retirement.
- Ownership of a token and a right on an external registry are not assumed to match (see `docs/DVP_PROTOCOL.md`).
- `MockCreditToken` mirrors a synthetic credit record of the market's rights engine. It is not a J-Credit or any other issued credit, and holding it conveys nothing. The market record and the registry it names stay the reference; the mirror only lets a reader compare the two.

## Scope change from P81

P81 kept this directory empty and said that a contract for minting environmental-asset tokens was out of scope. Phase IV asked for local-EVM mocks (settlement token, carbon asset, settlement and escrow contracts, access control, event listener, reconciliation adapter), and they are added here under these conditions:

- The mocks run on the in-process EVM only. Nothing here can deploy to a testnet or mainnet.
- `MockCarbonAsset` represents synthetic units declared in the sandbox. Minting tokens for real environmental assets or certified credits is still out of scope.
- `MockCreditToken` (Phase IV, verifiable carbon market infrastructure) is minted only from a synthetic credit record that the sandbox's mock registry has confirmed, at the registry-confirmed quantity, on the in-process EVM.
- The conditions for any testnet work are unchanged:
  - an explicit, separate approval for testnet work;
  - issuer-verified contract addresses, chain IDs and decimals, recorded in the allowlist with source URL and date (the shipped allowlist of real tokens stays empty);
  - the conditions in [LEGAL_AND_COMPLIANCE_BOUNDARIES](../docs/LEGAL_AND_COMPLIANCE_BOUNDARIES.md).

## Contents

| Path | What it is |
|---|---|
| `src/MockSettlementToken.sol` | ERC-20 mock settlement unit (integer minor units, `MINTER_ROLE`, no permit or signature path) |
| `src/MockCarbonAsset.sol` | ERC-1155 mock of a synthetic asset: one id per asset, transfers only between accounts marked eligible, mock retirement |
| `src/DvPSettlement.sol` | DvP state machine: `open` (operator), `fundPayment` (buyer), `fundUnits` (seller), `settle` (anyone, both legs funded, before the deadline), `refund` (after the deadline, also while paused). An id is used once, ever |
| `src/SettlementEscrow.sol` | Holds both legs per settlement id. Only the `DvPSettlement` that created it can move anything. No owner, admin or recovery function |
| `src/MockCreditToken.sol` | ERC-1155 mirror of a synthetic credit record, one id per record. Terms: credit reference, evidence root, methodology pack hash, registry reference, issuance reference, registry quantity. Mint (bounded by the registry quantity), transfer (eligible sides, Verified and unlocked credit, free units only), lock and unlock (trading hold), verification status (Verified, Disputed, Invalidated; Invalidated is final), and a retirement simulation (request sets units aside, a registry-mirror confirmation burns them). A reference or evidence root binds to one id only |
| `lib/credit-token-mirror.mjs` | Maps a market credit record to token terms, lists the contract calls that bring the token in line with the record, and rebuilds the token from its event log alone to compare it with the contract and the record. Units held outside the registry holder are reported as information, never as rights |
| `test-fixtures/ReentrantBuyer.sol` | Test-only attacker: re-enters `settle` and `refund` from its receive hook, or refuses to receive |
| `lib/local-chain.mjs` | In-process chain model: one block per state change, explicit caller addresses, time warp, and reorgs modelled by reverting state checkpoints |
| `lib/listener.mjs` | Event listener and reconciliation adapter: turns contract events into the market's settlement notices (ACCEPTED, INCLUDED, CONFIRMED at a confirmation depth, REORGED_OUT) and a statement for the reconciliation engine. Refuses to report a settlement whose on-chain terms differ from the market record |
| `lib/abi.mjs` | Minimal ABI encoding, decoding and revert decoding |
| `lib/solidity-lint.mjs`, `scripts/lint-solidity.mjs` | Repository rules for `src/` (see below) |
| `scripts/build.mjs` | Compiles with solc-js and fails on any compiler warning. `--check` compares with the committed `artifacts/` |
| `scripts/run-slither.mjs`, `slither-triage.json` | Runs Slither and fails on any result that is not triaged as accepted |
| `scripts/solc-js-cli.mjs` | A `solc`-compatible command (`--version`, `--standard-json`) that runs the pinned solc-js, for Slither |

## Running

```bash
cd contracts
npm ci
npm run check-build   # artifacts/ match a fresh compile
npm test              # contracts, fuzzing, market listener, lint rules
npm run lint          # repository rules on src/ and test-fixtures/
npm run slither       # needs slither-analyzer 0.11.3 (Python); SLITHER=/path/to/slither if not on PATH
```

`NFTM_FUZZ_SEEDS` and `NFTM_FUZZ_STEPS` raise the fuzzing budget (defaults 6 and 160).

## What is verified, and what is not

Measured locally on Node 22 in the development container:

- `npm test`: 28 tests, 28 pass.
  - 11 contract tests: mock labels, access control, term validation and one-time ids, DvP conservation, deadline boundary, reentrancy, a refusing receiver, pause and eligibility revocation, approval abuse and integer bounds, mock retirement, escrow constructor checks.
  - 1 model-based fuzz test: 6 seeds × 160 steps. Chain and model are compared after every step. Totals in that run: 231 accepted operations, 638 refused, 3 settlements and 15 refunds.
  - 4 market-listener tests: a clean settlement, a reorg before finality, a reorg deeper than the confirmation depth (goes to human review, no internal rollback), and a binding mismatch.
  - 4 tests that the lint rules fire on mutated sources.
  - 8 credit-token tests: mock label, roles and one-time bindings; minting bounded by the registry quantity; transfer holds and final invalidation; the retirement simulation; a seeded model-based run (4 seeds × 120 steps by default; in that run 121 operations accepted and 359 refused, every operation kind accepted at least once); and three tests against market credit records (an issued credit minted at the registry quantity, a token transfer that leaves the registry holder unchanged, a registry mismatch and evidence changed after issuance, retirement before and after the registry, an altered event log, and a reorganisation that drops a confirmation).
- `npm run lint`: 6 files, 0 findings. The rules in `src/`:
  - an exact compiler pragma and an SPDX line;
  - no `tx.origin`, `delegatecall`, `selfdestruct`, inline assembly, `payable`, low-level `call`, `unchecked`, `ecrecover` or on-chain randomness;
  - no upgradeable or proxy imports, and imports only from the pinned OpenZeppelin package;
  - `TECHNICAL MOCK` in every contract's NatSpec;
  - `nonReentrant` (or `onlySettlement`) on every external function that moves a settlement leg;
  - no key, keystore, mnemonic or `.env` file under `contracts/`.
- Slither 0.11.3 (crytic-compile 0.3.11, 100 detectors) on `src/`: 5 results before the fix, 4 after. The zero-address check was fixed. One `arbitrary-send-erc20` result and three `timestamp` results are accepted, with reasons, in `slither-triage.json`. After `MockCreditToken` was added, the same run (in a local virtualenv) still reports these 4 results and nothing on the new contract.

Not done and not claimed:

- **No external audit.** The triage is the project's own review.
- No formal verification of the contracts. The fuzz tests are bounded random testing against a model, not a proof.
- The credit-token mirror is not wired into the market service or the API. A test (or an operator) runs `mirrorActions` and sends the calls; the market never waits for the chain, and nothing in the market changes when a token moves. The terms are fixed when a credit is defined: evidence amended later is reported (`TERMS_DIFFER:evidenceRootHash`), not rewritten on chain.
- The in-process EVM is not a chain. It has no mempool, gas market, block producers or consensus, so front-running, fee spikes and real reorgs are not exercised. The test chain sets the block timestamp. The confirmation depth (2) is a parameter of the model, not a property of any network.
- Native `solc` could not be downloaded in the development environment (binaries.soliditylang.org was blocked), so compilation and Slither use solc-js 0.8.39. Bytecode from the native compiler of the same version is expected to match but was not compared.

## Toolchain

| Component | Version | Note |
|---|---|---|
| solc (solc-js) | 0.8.39 | `evmVersion` prague, optimizer on (200 runs), no via-IR |
| OpenZeppelin Contracts | 5.6.1 | |
| @ethereumjs/evm, @ethereumjs/util | 10.1.3 | |
| @noble/hashes, @noble/curves | 2.4.0 | pinned through `overrides`; 2.5.0 was only days old when this was written |
| tmp (dependency of solc-js) | 0.2.7 | pinned through `overrides`. solc 0.8.39 pins 0.2.6, which has a high-severity path-traversal advisory (GHSA-7c78-jf6q-g5cm). solc-js uses it only in its SMT-solver path, which the build does not call. `npm audit` reports 0 vulnerabilities after the override |
| Node.js | ≥ 20.19 | required by @noble |
