# Devpost submission kit

## Name
NaFT — Trust Every Tonne

## Elevator pitch
Portable, buyer-verifiable evidence packs for agricultural carbon estimates. Replay the valuation locally, identify missing evidence, and know what still needs review.

## Story
Carbon-related procurement decisions need transparent assumptions and evidence. NaFT explores a workflow that lets a buyer inspect the inputs rather than rely on an unexplained final number. A synthetic agricultural lot is ingested, validated and indexed; a portable evidence pack is then generated. An exact BigInt calculation and independent Python Fraction oracle reproduce the estimate. Five selectable cases show a normal pack, missing evidence, modified bytes, a wrong formula version and a wrong unit. The English interface offers next steps and downloadable JSON for independent replay.

## Sustainability goal and intended users
Agricultural carbon project operators and buyers reviewing environmental information. The hypothesis is that clearer evidence and lower verification friction can support more transparent sustainable procurement. We have not measured emissions reductions, actual purchase decisions or time savings.

## Built with
Node.js, BigInt, Python Fraction, SQLite, SHA-256, JSON/CSV, HTML/CSS/JavaScript, GitHub Actions; Playwright is used only for browser testing.

## Limitations / attribution
Synthetic data only. No certification, rights verification, real market price, trade, or production service. A trusted external digest is needed to detect self-consistent replacement. The earlier NaFT dMRV and IEEE research code predates this submission; PRs #3–#6 record the valuation, edge, buyer and ingestion work (December 9–10, 2026). PR #7 adds the demo and interface. Disclose all prior work and AI assistance; obtain organizer confirmation before entering if reuse eligibility is uncertain. The repository is public but does not have a blanket open-source license. Do not claim endorsement or partnership.

## Links and final human checks
- Source: https://github.com/Takzin1/NaFT-Market/tree/feat/green-shift-demo
- Instructions: greenshift/README.md
- PR: https://github.com/Takzin1/NaFT-Market/pull/7
- Rules: https://green-shift-hacks.devpost.com/rules
- Upload the English video to a judge-accessible video host and paste its actual URL.
- Verify participant eligibility and organizer permission for reuse; list all actual team members.
- Verify the latest CI run and submit the Devpost page before the deadline.
- No deployment, merge, or Devpost submission is performed by this kit.
