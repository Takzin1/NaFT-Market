# Phase V Baseline Audit

The refs and check runs below were verified on 2026-12-10. All six PRs were open drafts and GitHub reported them mergeable with their stated bases.

| PR | Base | Verified head | Delta against its own base | CI on that head |
| --- | --- | --- | --- | --- |
| [#2](https://github.com/Takzin1/NaFT-Market/pull/2) | `main` | `7218e28` | 9 files, +432. Separate synthetic EVM conversion and mock settlement | [Market testnet](https://github.com/Takzin1/NaFT-Market/actions/runs/48335283315) |
| [#3](https://github.com/Takzin1/NaFT-Market/pull/3) | `main` | `e965ee7` | 13 files, +620. Exact valuation, Python oracle, Colab | [Quantitative valuation](https://github.com/Takzin1/NaFT-Market/actions/runs/48346407534) |
| [#4](https://github.com/Takzin1/NaFT-Market/pull/4) | #3 | `14fde63` | 10 files, +266. Edge migration and authenticated local staging API | [Edge frontier](https://github.com/Takzin1/NaFT-Market/actions/runs/48348148722) |
| [#5](https://github.com/Takzin1/NaFT-Market/pull/5) | #4 | `8977055` | 12 files, +404/−1. Offline buyer pack and verification | [Buyer verification](https://github.com/Takzin1/NaFT-Market/actions/runs/48447343945) · [Edge](https://github.com/Takzin1/NaFT-Market/actions/runs/48447343901) · [Valuation](https://github.com/Takzin1/NaFT-Market/actions/runs/48447343910) |
| [#6](https://github.com/Takzin1/NaFT-Market/pull/6) | #5 | `253bb62` | 8 files, +214. Single-row local storage and intake | [Data ingestion](https://github.com/Takzin1/NaFT-Market/actions/runs/48448093131) |
| [#7](https://github.com/Takzin1/NaFT-Market/pull/7) | #6 | `422067e` | 10 files, +257. Green Shift submission kit, offline CLI and browser demo | [Green Shift demo](https://github.com/Takzin1/NaFT-Market/actions/runs/48560554710) |

Each parent in the #3→#7 chain is an ancestor of the next HEAD. `git merge-tree --write-tree` also reported a clean synthetic merge between #2 and #7. That calculation did not advance either branch. #2 has its own tests and is outside the provenance branch. The table records successful exact-HEAD CI runs. The separate EVM suite was checked through that CI.

The local annotated tag `green-shift-submission-2026-12-10` preserves PR #7's submission-kit commit `422067e6620c12f09e98ed7a753bd8cc23289340`. The submission kit records external submission and organizer approval as human steps. Their completion was not independently verified. [Submission kit](../greenshift/SUBMISSION.md)

The Phase V branch starts from #7. Its first local commit, `14b4425`, carries the previously tested CSV Evidence Intake v2 from `6612fbf`. Applying those changes produced no conflicts. This keeps the work on top of approved-row intake and previous buyer verification while preserving the Green Shift tree.

## Local regression

The exact `422067e` archive passed **31/31** tests, including the Green Shift Chromium test. The Phase V branch passed **49/49** non-browser tests on Node.js 22.23.5 and 24.22.3, and **1/1** Chromium test separately. The combined 50 consist of 31 Green Shift baseline tests, 11 CSV Intake v2 tests, and 8 provenance tests. The Green Shift CLI walkthrough also ran. The Colab notebook code cells ran locally in quick mode. A Google-hosted runtime was not exercised.
