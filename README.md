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

「固定価格・相対取引」では、固定価格の購入、見積依頼と回答、模擬償却を操作できます。「参加資格と審査」では、自分の参加資格、法人の承認依頼、審査案件を確認できます。法人承認が必要な取引は、同じ組織の別の利用者が内容を確認してから、作成者が実行します。

`npm start -- --memory --seed institutional` で、あおば食品の取引に1人の承認が必要な合成デモを起動できます。「購入者：あおば食品」で依頼を作り、「あおば食品の承認担当（合成）」で内容を確認します。

## PROJECT VERITAS Phase I

ブランチ `feat/veritas-phase1-integrated-assurance`（PR #10 の先頭 `10eab8c` から作成、未マージ）では、クレジットの権利の記録、署名の鍵の信頼、買い手の検証を、市場のコードを使わずに確かめられるようにしました。データはすべて合成です。検証の道具が返す PASS は購入の判断、認証、登録簿上の保有、法的な権利のどれでもなく、決めるのは人です。

`npm run demo:veritas:check` は `examples/veritas-buyer-packages/` にある合成のパッケージ11個に、リポジトリの外に写した検証のコマンドを実行し直し、保存した報告と同じになるかを確かめます。2026-12-29 の実行では、`npm test` は Node.js 20.20.2、22.23.5、24.24.0 のどれでも383件のうち383件が成功しました。TLA+ のモデルの結果は真正性を確かめていない jar で得たもので、形式検証の成功には数えていません。

- [実装の報告](docs/veritas/PROJECT_VERITAS_IMPLEMENTATION_REPORT.md)（所有者に決めてもらう事項は7章）
- [権利の記録](docs/veritas/RIGHTS_ASSURANCE_MODEL.md)、[鍵の信頼](docs/veritas/CRYPTOGRAPHIC_TRUST_MODEL.md)、[買い手の検証のバージョン3](docs/veritas/BUYER_VERIFICATION_V3.md)、[脅威と対策](docs/veritas/THREAT_MODEL.md)
- [形式検証](docs/veritas/FORMAL_VERIFICATION_REPORT.md)、[再検証のベンチマーク](docs/veritas/BENCHMARK_REPORT.md)、[研究の新しさ](docs/veritas/RESEARCH_NOVELTY_MATRIX.md)、[主張と根拠](docs/veritas/CLAIMS_EVIDENCE_MATRIX.md)
- [顧客との PoC の手順](docs/veritas/CUSTOMER_POC_PROTOCOL.md)、[未踏アドバンスト（SPRING 2027）の研究計画（案）](docs/veritas/MITOU_ADVANCED_SPRING_2027_RESEARCH_PLAN.md)、[実行したノートブック](notebooks/07_VERITAS_Phase_I.ipynb)

## ライセンス

本リポジトリにはライセンスを付与していない（All rights reserved）。
転記元の2リポジトリ（Takzin1/NaFT、Takzin1/NaFT-IEEE_Climate_Hackathon_Edition）は
それぞれ MIT ライセンスで公開されている。
