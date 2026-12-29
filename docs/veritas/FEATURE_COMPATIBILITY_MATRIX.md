# 機能の対応表（PROJECT VERITAS Gate A）

PR #3〜#9 の系列（定量評価と買い手の検証）の各機能が、PR #1〜#10 の系列（市場基盤）のどこに当たるかと、このブランチでの扱いをまとめます。調べたのは PR #9 の先頭 `badc252` と PR #10 の先頭 `10eab8c` です。

## 扱いの区分

| 区分 | 意味 |
| --- | --- |
| アダプタ | PR #9 の出力ファイルを市場の側のアダプタで読み、市場の状態に写す。PR #9 のコードは複製しない |
| 契約のテスト | 両方の系列が前提にしている振る舞いを、市場の側のテストで固定する |
| 参照 | このあとの Gate の設計で、比べる相手や形式の例として使う。コードは取り込まない |
| 取り込まない | 市場の系列に同じ役割のものがある、または範囲の外にある |

## 対応表

| PR | フォルダ | 機能 | 市場の系列の相手 | 関係 | 扱い | 理由 |
| --- | --- | --- | --- | --- | --- | --- |
| #3 | `valuation/` | 版付きの算定式、正確な有理数の計算、Python の独立した照合、感度の一括計算 | `packages/valuation-engine/`、`packages/quantification-engine/` と Python の照合 | 重複 | 取り込まない | 市場の系列に同じ役割の部品とテストがある。PR #9 のパッケージにある価値評価の受領書はデータとしてだけ読む |
| #4 | `edge/` | Cloudflare R2/D1 と Workers の API（ステージング） | なし（`apps/market-api` はローカルの Node.js） | 独自 | 取り込まない | 外部のクラウドへの配置を伴う。外部への送信をしない条件のため範囲の外 |
| #5 | `buyer/` | Buyer Verification v1（`naft-buyer-pack/1`）と Python の読み返し | `packages/buyer-verification/`、`tools/credit-verifier/`（v2、`nftm-credit-verification-package/2`） | 重複 | 参照 | v1 と v2 は形式が別。Gate D の v3 で、PR #9 のパッケージに入っている `naft-buyer-pack/1` を読み取りの対象に含めるかを決める |
| #6 | `ingestion/` | CSV と JSON の取込、点検の記録、`node:sqlite` の保存 | `packages/evidence-gateway/`、ジャーナルとスナップショット | 一部重複 | 取り込まない | 市場には別の保存の仕組み（ハッシュ連鎖のジャーナル）がある。`node:sqlite` は Node.js の実験的な機能 |
| #7 | `greenshift/` | 英語の審査員向けデモ | `apps/market-web/`、`tests/e2e/reviewer-demo.e2e.mjs` | 独自のデモ | 取り込まない | Gate F の画面は既存の `apps/market-web/` に足す |
| #8 | `provenance/` | 署名付きの証憑マニフェスト v2（Ed25519、`naft-evidence-trust-anchor/1`）、来歴のグラフ、影響を受けたマニフェストだけの再確認 | `packages/evidence-gateway/signed-transport.mjs`、`packages/evidence-graph/`、`packages/evidence-control-engine/` | 重複 | 参照 | 信頼の起点の形式は Gate C の鍵の来歴の設計で比べる。アダプタは PR #9 のパッケージを通してこの形式のアンカーを読む |
| #9 | `jump/src/agriculture.mjs`、`package.mjs` | 農業の原本の点検、研究用の Pack、署名付きの買い手パッケージ（`naft-agricultural-buyer/2`） | なし | 補完 | アダプタ | `adapters/agricultural-buyer/jump-package.mjs` が署名、原本の CSV、申告した入力、算定式、境界を確かめる |
| #9 | `jump/verify.py` | Python による完全な再現 | なし | 補完 | 参照 | アダプタは完全な再現をせず `NOT_REPLAYED` と報告する。完全な再現は PR #9 の検証器で行う |
| #9 | `jump/research/market-contract.mjs` | 市場の資産モデルが研究用の証憑で取引を許さないことの読み取りの契約 | `packages/market-domain/asset-model.mjs` の `tradability` | 契約 | 契約のテスト | このブランチに対して実行し合格。市場の側にも同じ振る舞いのテストを足した |
| #9 | `jump/src/delta.mjs`、`jump/research/bench.mjs` | 4つの方式（full、naive、incremental、semantic）での差分の比較、1,000〜100,000件 | `packages/quantification-engine/` の carbon-dag、`scripts/research/scale-experiment.mjs` | 重複 | 参照 | Gate E の A〜D の比較で、方式と規模の設定の参考にする |
| #9 | `jump/src/economics.mjs` | 仮定の売上と費用の分離、共同の MRV の試算 | `packages/distribution-engine/`、`packages/market-simulation/` | 一部重複 | 取り込まない | 研究上の推計を価格や分配金に変えない条件があるため、市場の状態には写さない |
| #9 | `jump/server.mjs`、`jump/web/` | ループバックの運用画面 | `apps/market-web/` | 独自 | 取り込まない | Gate F の画面は既存の画面に足す |

## 形式の対応

| PR #9 の形式 | 市場での扱い |
| --- | --- |
| `naft-agricultural-buyer/2` | アダプタで読み、`nftm-jump-package-check/1` の点検の結果を返す |
| `naft-evidence-trust-anchor/1` | パッケージと同じ経路で届くかぎり `SAME_CHANNEL_ONLY`。別の経路で受け取った鍵のハッシュと一致すれば `PINNED_OUT_OF_BAND` |
| `naft-buyer-pack/1` | パッケージの中のデータとして残す。市場の検証にはまだ使わない |
| ほかの12種類（`naft-valuation-receipt/1` など） | 読まない |
