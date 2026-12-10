# Evidence Provenance and Incremental Re-verification
[日本語](README.ja.md) · [Baseline and PR audit](BASELINE_AUDIT.md)

Phase V-A ties an approved synthetic rice CSV row to the existing valuation through a portable signed manifest. Phase V-B rechecks only the active manifests affected by a correction, revocation, or methodology change. The existing NaFT calculation and Buyer Verification pack format are reused.

## Offline reproduction

Requires Node.js 22 or 24, Python 3, and OpenSSL 3 with Ed25519 support.

```sh
scratch=$(mktemp -d)
node provenance/cli.mjs demo "$scratch/demo"
node provenance/cli.mjs verify "$scratch/demo/bundle" --anchor "$scratch/demo/demo-anchor.json"
python3 provenance/verify.py "$scratch/demo/bundle" --anchor "$scratch/demo/demo-anchor.json"
node provenance/cli.mjs graph "$scratch/demo/bundle" --anchor "$scratch/demo/demo-anchor.json"
```

The demo runs CSV intake with explicit row approval and generates an ephemeral issuer key. Its local demo anchor exercises the verification path. For a third-party verification, obtain the issuer’s public key and the expected manifest SHA-256 over an independent trusted channel. Supply those values to `node provenance/cli.mjs pin ISSUER PUBLIC_PEM EXPECTED_SHA NEW_ANCHOR`. The verification commands require that separate anchor. They make no network requests.

To issue from an existing approved intake store, run `node provenance/cli.mjs issue STORE LOT VERSION ISSUER YYYY-MM-DD PRIVATE_PEM NEW_BUNDLE [PREVIOUS_SHA256]`. The CLI writes the manifest digest for independent distribution. A revision after version 1 references its predecessor's manifest digest.

## Manifest and graph

The [schema](evidence-manifest.v2.schema.json) defines a signed envelope. The Ed25519 signature and manifest pin cover canonical UTF-8 JSON of the manifest body. The canonical subset uses Unicode scalar strings, safe integers, and UTF-16 key ordering. Each SHA-256 artifact name binds exact bytes. The bundle includes the raw CSV, source and usage terms, column and unit mapping, optional repairs, normalized row, method descriptor, original Buyer Verification pack, and valuation result. Rows use one-based physical CSV line numbers.

The [dependency graph](src/graph.mjs) connects original objects to normalization, the methodology and buyer pack, the value result, and each signed manifest. Revision-history edges preserve predecessor hashes. They do not make a newly verified correction depend on obsolete values from its predecessor. Python independently checks the signed envelope using OpenSSL, reads and normalizes the raw CSV with Python's CSV parser, checks the buyer evidence and receipt bindings, and reproduces the JPY result with the existing Fraction oracle. Node also rebuilds the exact Buyer Verification pack. Local intake approval is checked at issuance. The portable bundle establishes the selected row and signed contents, and carries no independent attestation of the identity of the intake operator.

Only synthetic input is admitted. The artifact types distinguish input quantities, hypothetical price assumptions, and derived estimates. The performance timings below are actual measurements of the software. Public certification, source authenticity, legal rights, official prices, and purchase decisions are outside the verification result.

## Incremental operations

Run `node provenance/cli.mjs reverify PLAN_JSON`. The local operator supplies the plan. Its `baseline` is a list of `{"bundle":"PATH","anchor":"TRUST_JSON"}` records as exported by the demo or issued separately. Paths resolve relative to the plan file. An `events` array can contain:

| Event | Fields | Effect |
| --- | --- | --- |
| `CORRECTION` | `bundle`, `anchor` | Check issuer, predecessor digest, next revision, source and value. Keep older evidence available for history. |
| `REVOCATION` | `sha256` | Flag active manifests that reference the affected artifact. Historical verification can still reproduce an older result and flags its revocation. |
| `METHODOLOGY_UPDATE` | `previous_sha256`, `replacement_sha256`, `descriptor` | Flag manifests on the old descriptor until an anchored revision using a supported descriptor is issued. |

Each re-verification session starts with a full verification of an immutable in-memory copy. The reverse index maps artifact hashes to active manifests. The CLI plan represents local operator decisions for revocation and methodology updates. Signed corrections and external trust pins are checked separately. Notifications, key rotation, persistence across sessions, and official methodology changes remain outside this implementation.

## Benchmarks

```sh
node provenance/benchmark.mjs > benchmark.json
```

[Benchmark dataset](fixtures/benchmark.json) · [Raw measured results](benchmark-results.json) · [Google Colab notebook](colab.ipynb)

The runner alternates full and incremental order and checks equal output after every event. It records five trials at 32, 128 and 512 lots. In the 512-lot run, median full versus incremental times were **267.419 vs 0.796 ms** for a one-lot correction and **265.036 vs 0.105 ms** for an eight-lot source revocation. The update that affected all lots took **2.627 vs 2.736 ms** to flag stale evidence. A shared methodology update touches every lot, so the incremental path can be slower. Methodology invalidation records a review requirement. It does not benchmark issuing and signing 512 replacement packs. Timing excludes file I/O, Python and the full baseline. [Measured results](benchmark-results.json)
