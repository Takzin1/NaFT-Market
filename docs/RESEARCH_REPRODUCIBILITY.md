# 研究の再現の手順

| 項目 | 内容 |
| --- | --- |
| 読み手 | 結果を自分の環境で再現したい研究者、審査員 |
| 目的 | テスト、オラクル、E2E、ベンチマーク、画面の画像、P83 と P84 の実験と形式モデルの検査を再現するコマンド、環境、乱数のシード、期待する結果を示す |
| 参照するコード | `package.json` のスクリプト、`tests/`、`scripts/bench/`、`scripts/docs/`、`scripts/research/`、`scripts/formal/`、`formal/tla/`、`.github/workflows/` |
| 検証の範囲 | P81 と P82 の手順は、2026-12-01 に Linux（4コア）、Node.js 22.23.4、Python 3.13、Playwright 1.63.0 と Chromium で実行して確かめました。P83 と P84 の手順は、2026-12-07 に Linux（4コア、Intel Xeon 2.30GHz、メモリ 16,087 MB）、Node.js 22.23.4、Python 3.13.18、OpenJDK 21.0.12.1、TLC 1.8.0 で実行して確かめました。Node.js 20 と 24 での確認は CI に任せています |

## 1. 環境

| 必要なもの | 用途 | リポジトリの依存か |
| --- | --- | --- |
| Node.js 20 以上（推奨は 22 か 24。20 は 2026年4月にサポートが終わっています） | すべて | 依存のパッケージはありません |
| Python 3（標準ライブラリだけ） | 分配のオラクル、P84 のオラクル（`tests/oracle/continuum_oracle.py`）、日本語の文章の点検（`npm run lint:ja`） | いいえ。オラクルは Python がないと飛ばし、`NFTM_REQUIRE_ORACLE=1` のときは失敗にします |
| Playwright 1.63.0 と Chromium | ブラウザの E2E、審査員向けのデモ、画面の画像 | いいえ（CI でだけ `npm install --no-save` で入れます） |
| Pillow と日本語のフォント（IPA P ゴシック） | デモの GIF | いいえ |
| Java 11 以上 | TLA+ のモデルの検査（Java 21 で確かめました） | いいえ |
| TLC（`tla2tools.jar` 1.8.0、SHA-256 `28db9aefb82351b746c3d87cfab58a9c82ae704ebcc9ee7544b79e68462d6f1b`） | TLA+ のモデルの検査 | いいえ。`--download` で GitHub のリリースから `.cache/` に取得し、SHA-256 を照合してから使います。手元の jar は `TLA2TOOLS_JAR` で渡せます |
| NaFT Core のコミット `28c5edcb9b249eb37ac0351dbcaaea22a5259f0b` の取得物（作業ツリーに変更のないもの） | A〜D の比較（`npm run research:core`）だけ | いいえ。読むだけです。既定の場所は `../NaFT` で、`--naft` で変えられます。別のコミットや変更のある作業ツリーでは実行を拒否します |

テスト、デモ、規模の実験、外部の確定の模擬には、ネットワークの接続は要りません。データはすべて合成で、リポジトリの中にあるか、実行のときに作ります（`fixtures/naft/`、`config/calendars/`、`scripts/research/lib/`）。接続が要るのは、TLC の jar と NaFT Core を取得するときだけです。

## 2. コマンドと期待する結果

### 2.1 テスト、E2E、デモ（P81〜P83）

| 目的 | コマンド | 期待する結果 |
| --- | --- | --- |
| 単体・結合・セキュリティ・回復・研究のテスト | `NFTM_REQUIRE_ORACLE=1 npm test` | 170件がすべて成功。この環境で約6秒 |
| ブラウザの E2E | `npm run test:e2e` | P81 の16手順、P82 の13手順、P83 の審査員向けのデモの5つの場面がすべて成功 |
| 審査員向けのデモだけ | `npm run demo:reviewer`（画像を撮り直すときは `-- --screenshots docs/screenshots`） | 5つの場面が成功（[MITOU_REVIEWER_DEMO](MITOU_REVIEWER_DEMO.md)） |
| ベンチマークの正しさの検査 | `npm run bench:quick` と `npm run bench:p82:quick` | すべての検査に合格（時間のしきい値はない） |
| P82 のベンチマーク | `npm run bench:p82` | `reports/benchmarks/p82-distribution-benchmarks.json` を書き出す。15回の試行がすべて検査に合格 |
| OpenAPI の文書 | `npm run openapi` のあと `git diff --exit-code docs/openapi.json` | 差分なし |
| 以前の CLI のデモ | `npm run demo`、`npm run demo:connected` | 成功 |
| 画面の画像と GIF | [P82_DEMO_GUIDE](P82_DEMO_GUIDE.md) の5章 | `docs/screenshots/p82-*.png`、`docs/media/p82-distribution-flow.gif` |

### 2.2 実験と形式モデル（P84）

| 目的 | コマンド | 期待する結果と、この環境での時間 |
| --- | --- | --- |
| A〜D の比較（Claim 100 と 1,000、シード3つ） | `npm run research:core`（NaFT の取得物が `../NaFT` にないときは `node scripts/research/core-abcd-experiment.mjs --naft <場所>`） | `reports/continuum/core-abcd.json` と `raw/core-abcd-raw.json` を書き出す。`failures` が空。322.7秒 |
| A〜D の比較（小さい規模） | `node scripts/research/core-abcd-experiment.mjs --naft <場所> --quick` | ファイルを書かない。`failures: 0`。失敗が1件でもあれば終了コード 1。約5秒 |
| 規模の実験（Claim 100,000 まで） | `npm run research:scale` | `reports/continuum/scale.json` と `raw/scale-raw.json` を書き出す。628の正しさの検査に合格し、`failures` が空。253秒 |
| 規模の実験（小さい規模） | `npm run research:quick` | ファイルを書かない。212の検査に合格。失敗があれば終了コード 1。約1秒 |
| 研究コンソールの要約 | `node scripts/research/summarize-continuum.mjs` | `reports/continuum/summary.json` を書き出す |
| 外部の確定の模擬 | `npm run research:external` | `reports/continuum/external-settlement.json` を書き出す。シードが同じなら毎回同じ内容（`git diff` で差分なし）。約1.7秒 |
| 回復の時間 | `node scripts/bench/recovery-bench.mjs` | `reports/continuum/recovery.json` を書き出す。どの再起動でも状態のハッシュが一致。約15秒 |
| TLA+ の速い検査（22件） | `npm run formal`（jar がないときは `node scripts/formal/run-tlc.mjs --download --tier quick`） | 22件がすべて期待どおり。約36秒 |
| TLA+ のすべての検査（23件） | `npm run formal:all` | 23件がすべて期待どおりで、`formal/results/` を書き出す。深い検査に約7分（4コア） |

2026-12-07 に書き出したファイルの SHA-256 は [P84_RESEARCH_REPORT](P84_RESEARCH_REPORT.md) の11章にあります。時間を含むファイルは、実行のたびに値が変わります。

## 3. CI で実行するもの

| ワークフロー | いつ | 内容 |
| --- | --- | --- |
| `ci.yml` の `test` | プルリクエストと main への push。Node.js 20、22、24 | `npm test`（オラクルを必須にする）、以前の CLI のデモ、ベンチマークの正しさの検査、OpenAPI の文書の差分 |
| `ci.yml` の `e2e` | 同上。Node.js 22 | P81、P82 の E2E と審査員向けのデモ |
| `ci.yml` の `research-gates` | 同上。Node.js 22 | NaFT Core の固定したコミットを取得し、A〜D の比較を小さい規模で実行。規模の実験の小さい規模。外部の確定の模擬を実行し、コミットした結果と差分がないこと |
| `ci.yml` の `formal` | 同上 | TLC の jar を取得して SHA-256 を照合し、速い検査（22件）を実行 |
| `research-full.yml` | 手で起動したときだけ | TLA+ のすべての検査、A〜D の比較、規模の実験、回復の時間を実行し、結果をアーティファクトとして残す。リポジトリにはコミットしない |

CI の時間の値はランナーで変わるため、時間のしきい値は置いていません。

## 4. 乱数と時刻

結果が実行のたびに変わらないよう、乱数のシードと時刻を固定しています。

| テスト | シードと時刻 |
| --- | --- |
| 分配の性質テスト（3,000 件） | mulberry32、シード 820001 |
| オラクルとの比較（1,500 件 + 境界の3件） | mulberry32、シード 820002 |
| 分配のランダムな交錯（600 操作） | 線形合同法、シード 0x5eed82。時刻は 2026-11-30T00:00:00Z から1操作ごとに7分進める |
| 結合テスト | 時刻は 2026-11-30T00:00:00Z（月曜 09:00 JST）。営業日のテストは日本時間の時刻を指定 |
| P82 の E2E | 2026-12-01T01:00:00Z（火曜 10:00 JST）から実際の経過時間で進む時計 |
| P82 のベンチマーク | mulberry32、シード 820000 + 人数 + 回。時刻は 2026-11-30T00:00:00Z に固定 |
| 審査員向けのデモ | 2026-12-01 10:00（日本時間）から始める時計。ジャーナルは一時的なフォルダに作る |
| A〜D の比較 | 変更の割合のシナリオはシード 1、2、3。資産の参考の金額はシード 84 |
| 規模の実験 | シード 1 |
| 外部の確定の模擬 | プロファイルと方式ごとにシード 1〜10、各1,000件の指示 |

強制終了のテスト（SIGKILL）は、止める時点が実行ごとに変わります。どの時点で止まっても、再起動した状態が不変条件を満たし、2回目の再起動で同じ状態になることを確かめます。

## 5. 結果が変わりうる所

- 時間の測定は機械の性能と負荷で変わります。中央値と範囲で比べ、1回の値だけで判断しないでください。
- カレンダーのファイルを変えると、振込日と、古いジャーナルの再生の結果が変わります（再生の照合で起動を拒否します）。カレンダーは新しいバージョンのファイルとして追加します。
- `npm start` の画面の操作は実際の時刻で動くため、模擬の銀行振込の振込日が実行する時刻によって変わります（[P82_DEMO_GUIDE](P82_DEMO_GUIDE.md) の1章）。
- A〜D の比較の正解と D の判断は、どちらも NaFT Core の固定したコミットの定義に依存します。別のコミットで実行するには `--allow-other-commit` が要り、その結果は 2026-12-07 の結果と比べられません。
- 回復の時間（`recovery-bench.mjs`）は、ファイルシステムのキャッシュが温まった状態の値です。

## 6. データの出所

| データ | 出所 | 権利と注意 |
| --- | --- | --- |
| NaFT の証憑のバンドル（`fixtures/naft/`） | NaFT Core（MIT）から書き出した合成のデータ | `NOTICE.md` のとおり MIT の表示を保つ |
| A〜D の比較の Claim と変更 | 実行のときに、NaFT Core の固定したコミットの `syntheticClaim` で合成の Claim を作る。変更はこのリポジトリのコード（`scripts/research/lib/naft-core.mjs`）が入力に当てる | NaFT のコードとデータはこのリポジトリに複製しない |
| 規模の実験の世界 | `scripts/research/lib/` のコードがシードから作る合成のデータ | 実在の制度、方法論、圃場と関係がない |
| 外部の確定の模擬の通知 | シードから作る合成の通知 | 障害の割合や深さは研究の設定で、実在のチェーンや発行体の測定ではない |
| 合成の生産者、資産、価格 | このリポジトリのテストとデモの中で作るもの | 実在の人や圃場と関係がない |
| 営業日のカレンダー | 作者が祝日の決まりから書き出した合成のデータ（AI の支援あり） | 公式の資料と照合していない |
| 為替とペッグの値 | 市場管理者が入力する仮定値（既定は 1 USD = 150 円、ペッグ 1.00） | 市場データではない |
