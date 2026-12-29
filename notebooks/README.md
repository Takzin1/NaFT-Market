# Research notebooks

Seven notebooks with stored outputs: six from Phase IV and one from PROJECT VERITAS Phase I. Each one starts with the
data it uses, the command that reproduces it and the boundary of its results, and ends with its limits.

| Notebook | Data | Main source |
| --- | --- | --- |
| 01_dMRV_Quantification | SYNTHETIC | quantification engine, Python oracle in `tests/oracle/` |
| 02_Carbon_Valuation | SYNTHETIC (simulation and assumed model prices, assumed costs) | valuation engine |
| 03_Market_Simulation | SYNTHETIC SIMULATION, seeds 1 to 20 | market simulation |
| 04_Transaction_Cost_Analysis | SYNTHETIC SIMULATION, seeds 1 to 10 | market simulation |
| 05_Incremental_Verification_Benchmark | MEASURED on synthetic programs | `reports/benchmarks/`, a fresh quick DAG run |
| 06_Rights_State_Validation | SYNTHETIC, seeds 1 to 10 | rights model, `MarketService`, `scripts/research/rights-walk.mjs` |
| 07_VERITAS_Phase_I | SYNTHETIC scenarios; MEASURED benchmarks on synthetic programs; TLC results from a jar whose authenticity is not confirmed | `reports/buyer-decision/`, `examples/veritas-buyer-packages/`, `scripts/research/veritas-poc-metrics.mjs`, `reports/benchmarks/veritas-*`, `formal/results/veritas/` |

No notebook uses a real market price, a real registry, a real measurement or personal data.

## Running

The notebooks use the Python standard library (3.10 or later) and call Node 20 or later. The Phase IV notebooks get
their data from `scripts/research/phase4-notebook-data.mjs`, which runs the market's own engines on synthetic inputs.
Notebook 07 reads the committed results of PROJECT VERITAS Gates D to G and repeats the judge demo check and the PoC
quantities.

```
python3 -m pip install nbformat nbclient ipykernel
python3 scripts/research/build-notebooks.py --execute            # all seven
python3 scripts/research/build-notebooks.py --execute --only 05  # one
```

`scripts/research/build-notebooks.py` holds the cells; edit it rather than the `.ipynb` files. Notebook 05 repeats
a quick benchmark run, and notebook 07 times the version 3 command, so those timings change with the machine; every
other output is deterministic. The first line of each notebook names the commit it ran on; `-dirty` means it ran on
uncommitted changes of that commit (notebook 07 was executed before the Gate H commit).
