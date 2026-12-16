# NaFT Market

一次産業の環境価値を扱うための、トークン化・RWAマーケット基盤（開発中）。

NaFT の dMRV（証憑・再検証基盤）をバックエンドに、環境価値のトークン化と
マーケット機能を構築していくための統合リポジトリ。

## 構成

| ディレクトリ | 内容 | 出所 |
|---|---|---|
| `core/` | NaFT 本体（dMRV：制度改定時の見直し対象を依存関係で逆引きする再検証基盤） | Takzin1/NaFT から転記 |
| `ieee/` | 研究版（証憑→トークンのゲート設計、変換式の研究プレビュー、規制比較のワーキングペーパー等） | Takzin1/NaFT-IEEE_Climate_Hackathon_Edition から転記 |

## 状態と境界

- トークン化は研究プレビューの段階にある。合成データのみを対象とし、
  実在のカーボンクレジットの発行・移転・売買は行っていない。
- 本番化に必要な法的権利・レジストリ同意・規制レビューのゲートは
  `ieee/` 側の Issue #66（本番レジストリ権利ゲート）に整理されている。

## ライセンス

本リポジトリにはライセンスを付与していない（All rights reserved）。
転記元の2リポジトリ（Takzin1/NaFT、Takzin1/NaFT-IEEE_Climate_Hackathon_Edition）は
それぞれ MIT ライセンスで公開されている。

## Quantitative Frontier

[valuation/](valuation/README.md) — 研究用の金額換算式・合成シナリオ、独立Python検証、Colab、性能比較。公式認証量・実勢価格ではない。

## Edge Frontier

[edge/](edge/README.md) — Cloudflare Workers/R2/D1 staging migration, content hashes and authenticated valuation API. No remote deployment yet.

## Buyer Verification v1

[buyer/](buyer/README.md) — 合成1ロットのオフライン証憑照合・金額再現・買い手用検証票。公的認証・購入適否は未確認。実資産・本番公開なし。

## Data Ingestion Frontier v1

[ingestion/](ingestion/README.md) — 合成JSON/CSVのローカル投入・重複排除・隔離・買い手検証パック生成。外部データ・本番未接続。

## Evidence Intake v2

合成の稲作CSVを、行ごとの点検、明示承認、ローカル登録、買い手用パックの独立Python照合まで処理します。点検だけなら保存先は作成されません。

```sh
node ingestion/intake-cli.mjs check /tmp/naft-rice-intake \
  ingestion/fixtures/rice-intake.csv ingestion/fixtures/rice-source.json ingestion/fixtures/rice-mapping.json
```

合成例は8行です。異常行を差し替えた後、指定の4行を承認し、再実行しても4件のままであることを確認しました。全手順、訂正と旧版の再検証、40件のテスト、未検証事項を取込READMEに記載しています。[実行手順](ingestion/README.md#evidence-intake-v2--合成の稲作csv)

## Evidence Provenance and Incremental Re-verification

[日本語](provenance/README.ja.md) · [English](provenance/README.md) · [PR監査](provenance/BASELINE_AUDIT.md)

署名付きの Evidence Manifest v2 で合成CSV原本から試算額までを照合し、訂正・失効・方法論の更新が影響する証憑を再検証します。独立Python検証と全件・差分の比較Notebookを収録しています。

## OPERATION JUMP — 農業証憑と経済価値

[合成1圃場の実行手順](jump/README.md) · [実験結果と限界](jump/docs/research.md) · [JA向け実証準備資料](jump/poc/README.md)

`node jump/server.mjs` で研究用の運用画面を起動。算定・署名照合・費用比較・取引制限を確認できます。制度認証や実際の売買は行いません。
