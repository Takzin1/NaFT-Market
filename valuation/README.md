# NaFT Quantitative Frontier / v1

Research-only, independent valuation layer. No certification, tradability, financial execution or token minting. Existing core and IEEE computation remain unchanged.

## Data and mathematics
- data/formulas.v1.json: versioned formula registry, units, source register, methodology boundaries.
- data/scenarios.v1.json: 8 synthetic golden cases, not market observations.
- data/price-observations.schema.json: local licensed observation format; no price feed or actual observations bundled.
- Quantity is an integer number of micro-tCO2e, price is integer JPY/t, probability and fee are basis points, cost is unconditional expected JPY. The joint probability is not a measured success rate.
- Gross = Q × P; expected net = Q × P × p × (1-f) − C (Q in tonnes). Exact rational arithmetic; round half away from zero only at final output. Break-even is the minimum integer JPY/t for exact nonnegative net; null if effective quantity is zero (no identifiable price threshold).
- The bridge reuses IEEE's offline preview and hashes the result. A research estimate or synthetic eligible quantity is not certified volume. AG-005 official calculation is not implemented by this new layer; AG-004 remains unsupported. No change to existing methodology adoption gates.
- JPX price redistribution is restricted: no automatic scraping/mirroring. Acquire rights and verify timestamp, category, units and provenance before using actual observations. MAFF simulator links are references only, not imported official formulas.

## Run
From repository root, Node 20+ and Python 3:
```sh
node --test valuation/test/engine.test.mjs
node valuation/cli.mjs preview ieee/fixtures/ieee-tokenization-synthetic-v1.json valuation/data/assumptions.example.json
node valuation/benchmark.mjs
```

[Open the Colab notebook](https://colab.research.google.com/github/Takzin1/NaFT-Market/blob/feat/quantitative-valuation/valuation/colab/NaFT_Quantitative_Lab.ipynb). It prints the checked-out SHA; for exact reproduction checkout the recorded SHA before running. A seeded Monte Carlo and sensitivity plots are illustrative, not calibrated. The notebook can run independently of the market contract.

## Performance
Price sweep hoists invariant rational factors; batch memoization is scoped to one call and keys all validated inputs. Benchmark compares exact equivalent outputs, warms both paths, alternates execution order, reports median/p95 and individual samples for unique prices, repeated scenarios and all-unique scenarios. Memoization may be slower when all rows are unique; choose the appropriate path. No global cache, no change to MRV compiler performance. CI runs tests and records the benchmark artifact. No latency target is claimed before measurement.

## Remaining
Official methodology formula extraction/version verification, licensed historical price observations, actual cost/uncertainty estimation, validation of imported prices, full MRV compiler profiling/optimization and testnet integration remain separate work.
