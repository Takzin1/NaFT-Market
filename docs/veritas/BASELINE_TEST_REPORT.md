# ベースラインのテストの記録（PROJECT VERITAS Gate A）

2026-12-29 に、統合の前と後で既存のテストを実行した記録です。2つの系列は別々に数えます。環境は Linux x64、Node.js v22.23.5、Python 3.13.18（PR #9 の Python の依存は作業用の仮想環境に入れた openpyxl 3.1.5 と pypdf 6.21.4）、OpenJDK 21.0.13.1、Chromium（環境に入っていた `/opt/pw-browsers` のもの）です。

## 市場基盤の系列（PR #10 の先頭 `10eab8c`）

| コマンド | 統合の前 | 統合の後 |
| --- | --- | --- |
| `npm test` | 312件のうち312件が成功、失敗とスキップは0件（16.1秒） | 318件のうち318件が成功、失敗とスキップは0件（12.8秒）。足したのは `tests/integration/jump-contract.test.mjs` の6件 |
| `NFTM_REQUIRE_ORACLE=1 npm test` | 312件のうち312件が成功 | 318件のうち318件が成功、失敗とスキップは0件 |
| `contracts/` の `npm test` | 開発用の依存を入れる前は8件のうち4件が失敗（`ERR_MODULE_NOT_FOUND`）。`npm ci --ignore-scripts` のあとは28件すべて成功 | 28件のうち28件が成功 |
| `npm run test:e2e` の6本 | carbon-web 10、institutional-web 7、market-web 16、p82-distribution 13、reviewer-demo 7、settlement-web 13 の手順がすべて成功（計66） | 同じ6本の66の手順がすべて成功 |
| `npm run bench:quick` | `"checks":"PASS"` | `"checks":"PASS"` |
| `npm run demo`、`npm run demo:connected` | どちらも完了 | どちらも終了コード0で完了 |
| `npm run openapi` と `git diff --exit-code docs/openapi.json` | 差分なし | 差分なし |

`docs/TEST_REPORT.md` が記録している 2026-12-22 の `NFTM_REQUIRE_ORACLE=1 npm test` の312件、`contracts/` の28件と同じ数でした。

### TLA+ の速い検査

CI と同じ `--download` の手順では、jar の SHA-256 が固定値と合わずに終了コード2で止まります（原因は [監査](REPOSITORY_INTEGRATION_AUDIT.md) の「TLC の SHA-256 の不一致」）。固定値を変えずに、取得した jar の SHA-256 を固定した一時的なマニフェストで実行した結果です。リポジトリの固定値による実行ではないので、CI の成功の代わりにはしません。

| jar | `formal/tla/checks.json`（ContinuumMarket） | `formal/tla/dvp-checks.json`（DvPSettlement） |
| --- | --- | --- |
| v1.7.4（SHA-256 `936a2620…`） | 22件すべて期待どおり | 27件すべて期待どおり |
| v1.8.0 の 2026-12-27 のビルド（SHA-256 `660e7b33…`） | 22件すべて期待どおり | 27件すべて期待どおり |

## 定量評価と買い手の検証の系列（PR #9 の先頭 `badc252`）

PR #9 の CI（`.github/workflows/jump.yml`）と同じコマンドを、PR #9 を取り出した別の作業ツリーで実行しました。

| コマンド | 結果 |
| --- | --- |
| `node --test greenshift/server.test.mjs ingestion/test/*.test.mjs buyer/test/*.test.mjs valuation/test/*.test.mjs edge/test/*.test.mjs provenance/test/*.test.mjs` | 49件のうち49件が成功 |
| `node --test jump/tests/{agriculture,delta,package,market,economics}.test.mjs` | 7件のうち7件が成功 |
| `node --test greenshift/browser.test.mjs jump/tests/browser.test.mjs`（Chromium） | 2件のうち2件が成功 |
| `node jump/cli.mjs verify` と `python3 jump/verify.py`（同梱のパッケージとアンカー） | どちらも `REPRODUCED`、`eligible: false`、`authenticity: UNCONFIRMED`、`certification: UNCONFIRMED` |
| `node jump/research/bench.mjs --quick` と `summary.py` | 完了 |
| `node jump/research/market-contract.mjs /home/user/veritas`（このブランチに対して） | `Market #1 denied verified research and stale evidence`、終了コード0 |

この系列のコードはこのブランチに取り込んでいないため、統合の後の件数は統合の前と同じです（58件）。

## 数え方

- 市場の系列の件数は `node:test` のテストの数です。PR #9 の系列の件数も `node:test` のテストの数ですが、1件のテストが含む検査の数は系列ごとに違うので、2つを足して比べません。
- 速さの数値は1回の実行の時間で、性能の比較には使いません。
