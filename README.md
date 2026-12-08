# NaFT Market

一次産業の環境価値を扱うための、トークン化・RWAマーケット基盤（開発中）。

NaFT の dMRV（証憑・再検証基盤）をバックエンドに、環境価値のトークン化と
マーケット機能を構築していくための統合リポジトリ。

## 構成

| ディレクトリ | 内容 | 出所 |
|---|---|---|
| `apps/`、`packages/`、`adapters/` | 合成環境価値の市場API、台帳、取引・審査の実装 | NaFT Market |
| `core/` | NaFT 本体（dMRV：制度改定時の見直し対象を依存関係で逆引きする再検証基盤） | Takzin1/NaFT から転記 |
| `ieee/` | 研究版（証憑→トークンのゲート設計、変換式の研究プレビュー、規制比較のワーキングペーパー等） | Takzin1/NaFT-IEEE_Climate_Hackathon_Edition から転記 |

## 状態と境界

- トークン化は研究プレビューの段階にある。合成データのみを対象とし、
  実在のカーボンクレジットの発行・移転・売買は行っていない。
- 本番化に必要な法的権利・レジストリ同意・規制レビューのゲートは
  `ieee/` 側の Issue #66（本番レジストリ権利ゲート）に整理されている。

## Phase IIIで追加した市場機能

`npm start -- --memory` で合成の参加者、資産、模擬決済を使うサンドボックスを起動します。取引参加資格、法人内の承認、取引リスク、審査案件を `MarketService.execute` で扱います。旧版のジャーナルは当時の規則で再生します。既存データを使う場合は、新規取引の前に運営担当者がポリシー、組織、参加者を登録し、合成の審査を完了してください。

- [Phase IIIの実装と検証結果](docs/PHASE_III_IMPLEMENTATION_REPORT.md)
- [市場APIの仕様](docs/openapi.json)
- [日本の法制度と今回の実装範囲](docs/japan-regulatory-boundary.md)

## ライセンス

本リポジトリにはライセンスを付与していない（All rights reserved）。
転記元の2リポジトリ（Takzin1/NaFT、Takzin1/NaFT-IEEE_Climate_Hackathon_Edition）は
それぞれ MIT ライセンスで公開されている。
