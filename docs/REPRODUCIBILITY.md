# 環境価値の研究の再現の手順

| 項目 | 内容 |
| --- | --- |
| 読み手 | Phase IV 環境価値の結果を自分の環境で再現したい研究者、審査員 |
| 目的 | 算定、価値評価、市場のシミュレーション、取引費用、差分の再検証、権利の状態の結果を再現するコマンド、環境、乱数の seed、期待する結果、データの区別を示す |
| 参照するコード | `package.json` のスクリプト、`scripts/bench/carbon-dag-bench.mjs`、`scripts/bench/phase4-market-bench.mjs`、`scripts/research/phase4-notebook-data.mjs`、`scripts/research/rights-walk.mjs`、`scripts/research/build-notebooks.py`、`notebooks/`、`tests/oracle/quantification_oracle.py`、`tools/credit-verifier/` |
| 検証の範囲 | 2026-12-22 に Linux（x86_64、4コア、Intel Xeon 2.30GHz、メモリ 16 GB）、Node.js 22.23.5、Python 3.13.18、Playwright 1.63.0 と Chromium で実行して確かめました。P81〜P84 の手順は [RESEARCH_REPRODUCIBILITY](RESEARCH_REPRODUCIBILITY.md) にあります |

## 1. 環境

| 必要なもの | 用途 | リポジトリの依存か |
| --- | --- | --- |
| Node.js 20 以上 | すべて | 依存のパッケージはありません |
| Python 3（標準ライブラリだけ） | 算定のオラクル、ノートブックの解析 | いいえ。オラクルのテストは Python がないと飛ばし、`NFTM_REQUIRE_ORACLE=1` のときは失敗にします |
| nbformat、nbclient、ipykernel | ノートブックを作り直して実行するときだけ | いいえ。保存した出力を読むだけなら要りません |
| Playwright 1.63.0 と Chromium | 環境価値の画面の E2E | いいえ（CI でだけ `npm install --no-save` で入れます） |

ネットワークの接続は要りません。資産、証憑、活動、登録簿、参加者は合成のデータで、リポジトリの中にあるか（`fixtures/carbon/`、`config/methodologies/`）、実行のときに seed から作ります。

## 2. コマンドと期待する結果

| 目的 | コマンド | 期待する結果 |
| --- | --- | --- |
| テスト（オラクルとの照合を含む） | `NFTM_REQUIRE_ORACLE=1 npm test` | すべて成功。件数は [TEST_REPORT](TEST_REPORT.md) にあります |
| トークンの写しのテスト | `cd contracts && npm test` | すべて成功（`credit-token.test.mjs` は8件） |
| 環境価値の画面の E2E | `node tests/e2e/carbon-web.e2e.mjs` | 10の手順がすべて成功 |
| 差分の再検証のベンチマーク（短縮） | `npm run bench:carbon:quick` | どの変更でも、差分で更新した状態が作り直した状態と一致（`equal true`）。この環境で約9秒 |
| 差分の再検証のベンチマーク（保存する版） | `npm run bench:carbon` | `reports/benchmarks/carbon-dag-benchmarks.json` を書き直す。時間は機械によって変わります |
| 市場の経路のベンチマーク（短縮） | `npm run bench:market:quick` | 7つの検査がすべて PASS。この環境で約3秒 |
| 市場の経路のベンチマーク（保存する版） | `npm run bench:market` | `reports/benchmarks/phase4-market-benchmarks.json` を書き直す。時間は機械によって変わります |
| 権利の状態の無作為の歩行 | `npm run research:rights-walk -- --seed 1 --steps 1500` | 違反 0件（`ok: true`）。この環境で約8秒 |
| ノートブックのデータ | `node scripts/research/phase4-notebook-data.mjs <topic>` | topic は `quantification`、`valuation`、`simulation`、`costs`、`rights`。同じ入力から同じ JSON |
| ノートブックの作り直しと実行 | `npm run notebooks` | 6つのノートブックをエラーなしで実行し、出力を保存する。この環境で約112秒 |
| 検証のパッケージの確認 | `npm run verify:credit -- <パッケージ> --trusted-keys <鍵の一覧>` | 署名と中身の検査の結果（[BUYER_VERIFICATION_V2](BUYER_VERIFICATION_V2.md)） |

CI は `npm test`、短縮のベンチマーク（`bench:carbon:quick`、`bench:market:quick` を含む）、`openapi.json` の差分、環境価値の画面の E2E を実行します。

## 3. 乱数と時刻

| 実験 | seed | 時刻 |
| --- | --- | --- |
| 差分の再検証のベンチマーク | 42（合成のプログラムと変更の選び方） | 壁時計の時間を測るだけで、結果には使いません |
| 市場の経路のベンチマーク | 7 | テストの時計。記録の時刻は実行によらず同じです |
| 市場のシミュレーション（ノートブック 03） | 1〜20 | 使いません。手（tick）で進みます |
| 取引費用（ノートブック 04） | 1〜10 の各 seed を、11の条件それぞれで実行 | 使いません |
| 権利の状態の歩行（ノートブック 06） | 1〜10。1回 1,500 手 | テストの時計を1手ごとに1秒進めます |
| 算定と価値評価（ノートブック 01、02） | 使いません | 使いません |

シミュレーションの乱数は mulberry32 で、整数は棄却法で引きます。同じ設定からは同じ結果になり、`result_hash` が一致します。ノートブック 03 では seed 1 を2回実行し、結果のハッシュが一致することを確かめています。

## 4. 結果が変わりうる所

- ベンチマークの時間は機械、負荷、Node.js のバージョンで変わります。ノートブック 05 は短縮のベンチマークをその場で実行し直すので、その表の時間は実行のたびに変わります。保存した報告と同じ機械でも、短縮のときは繰り返しが少ないので、中央値が数割ずれることがあります（ノートブック 05 では保存した値の 1.12〜1.76 倍でした）。
- 差分の再検証で計算し直した節の数は中央値です。短縮のときは変更の標本が少ないので、数個ずれることがあります。
- ほかの出力（算定、価値評価、シミュレーション、費用、権利の歩行の数と表）は、同じコミットなら同じになります。

## 5. データの区別

| 区別 | 意味 | 当てはまるもの |
| --- | --- | --- |
| `SYNTHETIC` | このリポジトリで作った合成のデータ | 活動、証憑の文書、参加者、登録簿、資産。ノートブック 01、02、06 のデータ |
| `SIMULATION` | 仮定した決まりで seed から作った結果 | ノートブック 03、04 の価格、約定、費用 |
| `MEASURED` | この環境で測った時間とメモリ | `reports/benchmarks/` の報告、ノートブック 05 |
| `RESEARCH_ASSUMPTION` | 出典を確かめていない仮置きの値 | 実行できる方法論のパックのパラメータ、ノートブック 02 の費用、シミュレーションの参照価格 3,000 円 |

実際の市場価格、実在の登録簿、実際の測定、個人のデータは、どの結果にも使っていません。`MEASURED` の時間は合成のデータで測ったもので、本番の処理能力や遅延を示すものではありません。

## 6. ノートブック

| ノートブック | 内容 | データ |
| --- | --- | --- |
| `01_dMRV_Quantification` | 方法論の登録簿、算定の式ごとの追跡、Python のオラクルとの照合（26件）、感度、版の違い、証憑の結び付けの限界 | `SYNTHETIC` |
| `02_Carbon_Valuation` | 見出しの欠損、シミュレーションとモデルの価格の行の正確な再計算、損益が0になる数量、リスク、断る入力、品質の指標 | `SYNTHETIC`、仮定の価格と費用 |
| `03_Market_Simulation` | 20の seed の統計、再現性、品質の影響、効果のないことを確かめる対照、最低の品質、2つの区画 | `SIMULATION` |
| `04_Transaction_Cost_Analysis` | 明示の費用と暗黙の費用の内訳、決済の固定費と注文の大きさ | `SIMULATION` |
| `05_Incremental_Verification_Benchmark` | 保存した報告の読み取り、差分の再検証が割に合わなくなる変更の割合、その場での短縮の実行 | `MEASURED` |
| `06_Rights_State_Validation` | 遷移の表のグラフの検査、筋書きのある操作、10の無作為の歩行 | `SYNTHETIC` |

ノートブックの中身は `scripts/research/build-notebooks.py` にあります。直すときは `.ipynb` ではなくこのスクリプトを直して、ノートブックを作り直します。`tests/research/phase4-notebooks.test.mjs` は、6つのノートブックが実行済みで、エラーの出力がなく、データの区別と再現の手順と境界を書いていることを確かめます。
