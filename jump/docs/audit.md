# Stage 0 • 2026-12-16 UTC
GitHub branches, all PRs and open issues, local fetch and archive runs. [Market](market-refs.txt) and [Core](core-refs.txt) record tips including 140 Core branches (inventory by SHA and subject, not 140 full suite runs). A = reproduced, B = code seen / insufficient verification, C = partial, D = design, E = new scope. No cross-PR test totals.

|Market tip|base|finding|
|---|---|---|
|main 6d3c1d0|—|A embedded Core impact test 614 cases, 107 FP, 0 FN. IEEE preview covered indirectly. No root market service.|
|#1 684906b|main|A npm test 251/251 in exact archive. P81 market, P82 distribution, P83 node control, P84 ABCD benchmark and newer mock DvP. B browser/Foundry/formal checks not rerun.|
|#2 7218e28|main|B synthetic EVM, excluded|
|#3 e965ee7|main|A valuation, BigInt and Python|
|#4 14fde63|#3|A local edge tests, B Workers/R2/D1 staging not deployed|
|#5 8977055|#4|A offline buyer|
|#6 253bb62|#5|A ingestion|
|#7 422067e|#6|A Green Shift browser|
|#8 ae90186|#7|A signed manifest, intake, incremental replay. JUMP base. 49/49 Node plus 1 Chromium, including inherited #3–7 paths, not separate reruns of each SHA.|

All eight open Drafts at snapshot, no other Market PR or standalone open issue. Git merge-tree #1 with #8 clean, but #1 alone introduces 389 files vs main. Keep separate, use its domain predicate in a cross-branch contract test. #1 uses single MarketService.execute, journal lock/hash/fsync and evidence epochs. No orders from estimates. #8 Actions Evidence provenance and Data ingestion green. Reviewed root README, core/docs/architecture.md, provenance, #1 package/scripts/workflows and model. Market all rights reserved, copied Core/IEEE MIT per root notice. No new deployment. Node 24.22.3 Linux, Python 3.12, OpenSSL, SQLite built-in, Playwright for browser. Existing 32/128/512 timings and P84 scale results measure different workloads.

Core main 24177fd17f71e790157078205fdf339a76d629b1 MIT, P77, bash tests/run.sh through syntax/security PASS (mixed suites, no single count). CI plus Pages and source workflows. Open #78 incremental overhead, #131–134 forest/AG-005/valuation integration B, #135 460643d P81 planner/P82 baseline/P83 scenarios through P90 standalone **63/63** A, #136 28c5edc Evidence Intelligence A (614 matrix and independent Python 3/3), #137 docs B. All eight open entries PRs. Core CI green for #135–137. No import of field datasets. #136 already removes the conservative extras under its bounded oracle. Do not claim that as a JUMP discovery.

C prior agricultural original → valuation link, cost allocation and evidence-aware operational views. D real registry / legal transfer. E restricted agricultural pack, paired replay, cross-domain decision fencing, research experiments and PoC forms.
