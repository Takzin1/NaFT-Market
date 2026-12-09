# NaFT Market — repository instructions

NaFT Market is a research sandbox for a version-aware environmental asset market: synthetic environmental assets, mock stablecoin settlement units (SIM-JPYC, SIM-USDC), an internal double-entry ledger, a research compliance gateway (KYC, KYB, AML) on synthetic identities, and trading control driven by evidence and methodology changes. It is not a production exchange, payment service or registry.

`core/` (Takzin1/NaFT) and `ieee/` (Takzin1/NaFT-IEEE_Climate_Hackathon_Edition) are unmodified copies of their source repositories (see NOTICE.md). The market code at the repository root reads them, or offline exports from them, through adapters.

## Boundaries

- Never move real funds, transfer or exchange real stablecoins, hold custody, send testnet or mainnet transactions, deploy contracts to a public network, or trade certified credits. A testnet send needs a separate, explicit approval and an allowlist verified against the issuer's official documents. The shipped allowlist of real tokens stays empty.
- No production settlement mode, and none that an environment variable can enable.
- Do not turn research estimates into tradable quantities, prices or payouts. Assets are synthetic and declared by the registrant. An internal PASS is not a credit certification, and a trading hold is an internal risk measure, not a cancellation of rights.
- A matching hash proves byte equality with an independently pinned value only. It does not prove authenticity of observations, scientific validity, legal rights or certification.
- Identity, KYB and screening data are synthetic. Never store identity documents, addresses or face images in fixtures, logs, journals or on a chain. Real sanctions lists and screening services stay behind mock adapters until their official data and terms of use are confirmed.
- Automated risk scores only support a human reviewer; they never make the final identity or suspicious-transaction decision.
- Public views never expose raw farmer data, personal data or field coordinates.
- Settled trades and audit history are never deleted or rewritten; corrections are new records.
- Never modify `core/` or `ieee/`. Changes to NaFT Core or the IEEE edition belong in their own repositories.
- Do not change the license policy of this repository. Keep the MIT notices in NOTICE.md for material derived from NaFT.
- Work on a feature branch. Never push to `main`; never merge a pull request without the owner's request.

## Code map

- `packages/market-core/`: `MarketService` (single command path `execute`, transactions, invariants, views), `transaction.mjs`, `journal.mjs` (hash-chained fsync journal, lock, recovery), `snapshot.mjs`.
- `packages/*-engine/`, `packages/evidence-gateway/`, `packages/evidence-graph/`, `packages/market-domain/`, `packages/shared/`: pure engines and shared primitives.
- `adapters/`: NaFT bundle and node-delta events, IEEE evidence, BlueCarbon receipt, credit registry (synthetic), identity verification and screening (mock), stablecoin (mock and gated testnet), blockchain helpers, settlement rails, assumption FX.
- `apps/market-api/`: HTTP API (`routes.mjs` drives both routing and `docs/openapi.json`), `main.mjs`.
- `apps/market-web/`: static web client. Display text lives in `messages-ja.js` and `messages-en.js`; keep internal codes and API fields unchanged when changing wording.
- `contracts/`: research Solidity contracts and their tests (local EVM only).
- `research/`: customer discovery kit and the economic model notebook. No interview result is recorded unless it actually happened.
- `src/`, `examples/`, `scripts/connect-naft.mjs`: the original CLI, kept unchanged for compatibility.

## Verification

Run before and after a change: `npm test`, `npm run test:e2e` (needs Playwright and Chromium), `npm run bench:quick`, `npm run demo`, `npm run demo:connected`, and `npm run openapi` followed by `git diff --exit-code docs/openapi.json`. Update `docs/TEST_REPORT.md` and any count quoted in README.md from the actual output. Do not quote counts from an older run.

## Japanese writing

記事、ドキュメント、PR の説明文、コミットメッセージなどの日本語の文章を書いたり直したりするときは、常に yomiyasu スキルで推敲してください。コードを直したあとの作業の報告には使わなくてかまいません。

- 対象は、日本語の README、`docs/` の文書、画面の表示文言（`apps/market-web/messages-ja.js`、`index.html`、`app.js` の文言）、PR の説明文です。
- コードの識別子、API の名前と値、状態コード、引用、出典の原文、生成した結果（`docs/openapi.json`、`reports/`）は書き換えません。
- 監査の記録と過去の測定結果は、歴史的な事実として内容を変えません。読みやすさのための表記の修正にとどめ、現在の状況は別の節に書きます。
- 安全上の制約、法的な制約、研究上の限界は、読みやすさを理由に削りません。
- `npm run lint:ja` は見直し候補を一覧にするだけです。件数を減らすことを目的にしません。
