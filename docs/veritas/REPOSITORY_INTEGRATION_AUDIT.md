# リポジトリ統合の監査（PROJECT VERITAS Gate A）

| 項目 | 内容 |
| --- | --- |
| 実施日 | 2026-12-29 |
| 作業ブランチ | `feat/veritas-phase1-integrated-assurance`（PR #10 の先頭 `10eab8c` から作成） |
| 読み手 | この統合をレビューする所有者と開発者 |
| 確かめた文書 | `AGENTS.md`、`CLAUDE.md`、`NOTICE.md`、`docs/adr/0001`〜`0003`。このリポジトリには `LICENSE` がなく、README のとおり権利を留保している |

## 基準点

作業を始めた時点で GitHub の REST API と `git ls-remote` で先頭を取り直し、指定された基準点と比べました。相違はありませんでした。

| 対象 | 指定された基準点 | 2026-12-29 の先頭 | 状態 |
| --- | --- | --- | --- |
| NaFT-Market PR #10 | `10eab8cbb87f0637d59d71c3d922d323f74c6609` | 同じ | ドラフト、未マージ |
| NaFT-Market PR #9 | `badc25242c197411f97d7c203542a63354069ddf` | 同じ | ドラフト、未マージ |
| Natural-Fungible-Token-Market PR #6 | `1a34bfca40795ece37eddf900b3eed2e35e08f30` | 同じ | オープン、未マージ |
| NaFT Core PR #136 | `28c5edcb9b249eb37ac0351dbcaaea22a5259f0b` | 同じ | オープン、未マージ |
| NaFT-IEEE_Climate_Hackathon_Edition `main` | （`ieee/` の転記元 `a254676`） | `a254676a3aa531b086586c93390c6c4384b7f542` | `ieee/` と同じ |

`core/` と `ieee/` は取り込みのコミット `6d3c1d0` から PR #10 の先頭まで1バイトも変わっていません（`git diff 6d3c1d0 10eab8c -- core ieee` が空）。

## 2つの系列

`main` は取り込みのコミット `6d3c1d0` だけで、どの PR もマージされていません。PR は次の3本の系列に分かれ、共通の祖先は `6d3c1d0` だけです。

```mermaid
flowchart LR
  main["main 6d3c1d0（core と ieee の転記）"]
  p1["#1 Phase III 制度と信頼（17コミット）"]
  p10["#10 Phase IV 検証可能な市場基盤（35コミット）"]
  p2["#2 合成 EVM トークンと模擬 JPY 決済（2コミット）"]
  p3["#3 定量評価"]
  p4["#4 Edge（Cloudflare）"]
  p5["#5 Buyer Verification v1"]
  p6["#6 データ取込"]
  p7["#7 Green Shift デモ"]
  p8["#8 証憑の来歴と差分再検証"]
  p9["#9 OPERATION JUMP（22コミット）"]
  main --> p1 --> p10
  main --> p2
  main --> p3 --> p4 --> p5 --> p6 --> p7 --> p8 --> p9
```

| 系列 | PR | `main` からのコミット | 変えたファイル | 主な置き場所 |
| --- | --- | ---: | ---: | --- |
| 市場基盤 | #1 → #10 | 35 | 457 | `packages/`、`adapters/`、`apps/`、`contracts/`、`formal/`、`docs/`、`tests/` |
| 合成トークン | #2 | 2 | 9 | `contracts/` 相当の試作 |
| 定量評価と買い手の検証 | #3 → #9 | 22 | 122 | `valuation/`、`edge/`、`buyer/`、`ingestion/`、`greenshift/`、`provenance/`、`jump/` |

PR #9 の系列はリポジトリの直下に独自のフォルダを作り、PR #10 の系列のフォルダには触れていません。両方が変えたファイルは `README.md` だけで、`.github/workflows/` は別々のファイルです。

## 重複と競合

| 観点 | 結果 |
| --- | --- |
| 同じファイルの競合 | `README.md` の1ファイルだけ。マージするときは手で合わせる必要がある |
| データの形式の識別子 | 衝突なし。PR #9 の系列は `naft-*/n`（15種類）、PR #10 の系列は `nftm-*/n`（55種類）を使う |
| HTTP の API | 別のプロセスで衝突なし。PR #10 は `apps/market-api`（OpenAPI で141のパス、151の操作）。PR #9 は `jump/server.mjs`（127.0.0.1:8731 の `/api`）と `edge/`（Cloudflare Workers の `/health`、`/v1/dataset`、`/v1/datasets`、`/v1/valuation`、ステージングだけ） |
| 正規化した JSON | 両方ともキーを並べ替えた JSON の SHA-256。PR #9 は安全な整数だけを許す。PR #9 の署名付きパッケージの署名の対象のバイト列を、市場の `canonical()` で作り直せることを確かめた |
| 考え方の重複 | 価値評価、買い手の検証、証憑の来歴と差分再検証、署名の信頼の起点が両方にある。詳しくは [機能の対応表](FEATURE_COMPATIBILITY_MATRIX.md) |

## 統合の方法

PR #9 のコードは複製していません。市場の側に次の3つを足しました。

| 追加 | 役割 |
| --- | --- |
| `adapters/agricultural-buyer/jump-package.mjs` | PR #9 の署名付きの農業の買い手パッケージ（`naft-agricultural-buyer/2`）を読むアダプタ。署名、マニフェストのハッシュ、原本の CSV のハッシュ、申告した入力と CSV の行の一致、算定式の再計算、研究用の境界を、パッケージの中身だけから確かめる |
| `fixtures/jump/` | PR #9 がコミットした出力ファイル2つのバイト単位の写し。出所は `NOTICE.md` に記録した |
| `tests/integration/jump-contract.test.mjs` | 契約のテスト6件。PR #9 の `market-contract.mjs` が前提にする市場の振る舞いも、ハッシュではなく振る舞いとして確かめる |

PR #9 の検証の全部（範囲のハッシュの導出、買い手パックの作り直し）は PR #9 の `jump/verify.py` が必要なので、アダプタは `NOT_REPLAYED` と報告します。パッケージと一緒に届く信頼の起点（アンカー）は同じ経路のものなので、別の経路で鍵のハッシュを受け取らない限り `SAME_CHANNEL_ONLY` とします。

逆向きにも確かめました。PR #9 の `jump/research/market-contract.mjs` をこのブランチに対して実行すると、`Market #1 denied verified research and stale evidence` を出して終了コード0で終わりました。PR #9 が固定している `packages/market-domain/asset-model.mjs` の SHA-256（`6578398d…`）は PR #10 でも同じです。

## TLC の SHA-256 の不一致

PR #10 の CI の `formal` は、`tla2tools.jar` の SHA-256 が固定値と合わずに失敗していました。原因を調べた結果は次のとおりです。

| 確かめたこと | 結果 |
| --- | --- |
| 固定値 | `formal/tla/checks.json` と `dvp-checks.json` が v1.8.0 の `28db9aef…` を固定している（2026-12-08 の市場のコードの取り込みのコミット `ef3c998` から） |
| 公式の配布元 | `https://github.com/tlaplus/tlaplus/releases/download/v1.8.0/tla2tools.jar`。GitHub の tlaplus/tlaplus のリリースで、HTTPS で取得した |
| v1.8.0 の現在の中身 | SHA-256 `660e7b33…`、4,515,185バイト。応答の `Last-Modified` は 2026-12-27、jar のマニフェストは `Implementation-Version: 2.0 2026-12-27`、`X-Git-Revision: 52a6ba2` |
| v1.7.4 の中身 | SHA-256 `936a2620…`、2,274,532バイト。`Last-Modified` は 2024-08-08、マニフェストは `2.0 2024-08-08`、`X-Git-Revision: 5a47802` |
| 署名 | どちらの jar にも `META-INF` の署名ファイルがない |

配布元は v1.8.0 の配布ファイルを同じ URL のまま新しいビルドに置き換えており、固定した時点のビルドはこの URL からはもう取得できません。不一致はこの置き換えで説明できます。ただし、置き換えのあとの jar が改ざんされていないことまでは確かめられていません。jar に署名がなく、配布元がチェックサムを公開しているかも確かめられなかったため、真正性は「GitHub の公式リリースから HTTPS で取得した」ところまでしか言えません。

固定値はまだ変えていません。照合を外さずに確かめるため、取得した2つの jar の SHA-256 を固定した一時的なマニフェストを作業用のフォルダに作り、速い検査を実行しました。

| jar | ContinuumMarket（22件） | DvPSettlement（27件） |
| --- | --- | --- |
| v1.7.4（`936a2620…`） | すべて期待どおり | すべて期待どおり |
| v1.8.0 の 2026-12-27 のビルド（`660e7b33…`） | すべて期待どおり | すべて期待どおり |

固定値を v1.7.4 に移すかどうかは Gate G で決め、[ADR-0004](../adr/0004-veritas-branch-integration.md) に所有者の確認事項として残しました。それまでは、CI の `formal` の失敗を成功扱いしません。

## 見つけたほかの問題

- `contracts/` の `npm test` は、開発用の依存（`@ethereumjs/evm`、`@noble/hashes` など）が入っていない作業ツリーでは8件のうち4件が `ERR_MODULE_NOT_FOUND` で失敗する。`npm ci --ignore-scripts` で入れると28件すべて成功した。コードの不具合ではなく手順の問題として記録する。
- PR #9 の系列は Node.js の `node:sqlite` を使い、実行のたびに実験的な機能の警告を出す。市場の系列はこの機能を使っていない。
