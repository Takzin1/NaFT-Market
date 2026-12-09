# 証憑の依存グラフ（P83）

| 項目 | 内容 |
| --- | --- |
| 読み手 | 市場の実装を読む開発者、研究の主張を確かめる人 |
| 目的 | 証憑から注文や振込までの依存関係をどう表し、止める範囲の説明と確認にどう使うかを示す |
| 参照するコード | `packages/evidence-graph/graph.mjs`、`packages/evidence-graph/market-graph.mjs`、`packages/market-core/evidence-control-service.mjs` |
| 検証の範囲 | `tests/unit/evidence-graph-control.test.mjs`（グラフの3件）、`tests/integration/evidence-control.test.mjs`。データは合成です |

## 1. 何に使うか

依存グラフは市場の状態から作る読み取り専用の表現です。次の2つに使います。

- 止める判断の記録に、変更されたノードから資産までの依存の経路と、止めたときに触れる注文、決済、分配、振込の一覧を付ける。
- 「Evidence Impact Explorer」（`#/impact`）で、ある資産を止めたら何に触れるかを、何も変えずに見せる。

止めるかどうかは、グラフではなく制御エンジン（[EVIDENCE_AWARE_CONTROL_ENGINE](EVIDENCE_AWARE_CONTROL_ENGINE.md)）が NaFT のノード単位の分類から決めます。グラフだけで「影響がない」と決めることはありません。

## 2. ノードと辺

辺は依存されるものから依存するものへ向けます（NaFT の `naft-provenance-1` と同じ向き）。たとえば `evidence → package → claim → asset → order` の順です。

| 種類 | 値 |
| --- | --- |
| ノードの種類（18） | `METHODOLOGY`、`METHODOLOGY_CLAUSE`、`EMISSION_FACTOR`、`PARAMETER`、`EVIDENCE`、`EVIDENCE_PACKAGE`、`FIELD_REFERENCE`、`ACTIVITY`、`DERIVED`、`CLAIM`、`ENVIRONMENTAL_ASSET`、`ORDER`、`TRADE`、`SETTLEMENT`、`DISTRIBUTION`、`PAYOUT_INSTRUCTION`、`RETIREMENT`、`HUMAN_ATTESTATION` |
| 辺の種類（8） | `derives_from`、`depends_on`、`verifies`、`references`、`supersedes`、`allocated_to`、`settled_by`、`governed_by` |
| ノードの属性 | ID、種類、バージョン、ハッシュ、状態、テナント、更新日時、出所、理由 |

市場の側のノードの ID は `naft:<NaFT のノード ID>`、`claim:<ID>`、`package:<ハッシュ>`、`methodology:<キー>`、`asset:<ID>`、`order:<ID>`、`trade:<ID>`、`settlement:<ID>`、`run:<ID>`、`allocation:<ID>`、`payout:<ID>`、`retirement:<ID>` です。NaFT の側のノードは、ノード単位の変更のイベントが運んできた経路にあるものだけをグラフに入れ、その経路のとおりに Claim へつなぎます。

## 3. 作り方と計算

- `DependencyGraph` は、依存されるものから依存するものへの索引（逆引きの索引）と、その逆の索引を、ノードと辺を変えるたびに更新します。変わったノードに依存するものは、全体を走査せずに辺をたどって見つけます。
- `traceDependents` は、起点から幅優先でたどり、到達したノードごとに最短の経路を1本記録します。判断の記録の「経路」はこれです。
- `buildMarketGraph` は、対象の資産の注文、約定、決済、分配の実行、振込、償却を、資産ごとに1回の走査でまとめてから組み立てます。状態は読むだけで変えません。
- `stopPreview` は、資産を止めたときに触れる記録の ID を種類ごとに一覧にします。取り消す注文、保留する決済、凍結する配分、保留する振込、送金中で止められない振込と、変えない記録（決済済みの決済、支払済みの振込、償却）です。
- `digest` は、ノードと辺を並べ替えてから SHA-256 を計算します。並べる順序によらず同じ値になり、ノードか辺が1つでも変われば変わります。判断の記録に残します。

## 4. 検査と安全側の扱い

`validate` は、閉路、存在しないノードを指す辺、孤立したノード、知らないノードや辺の種類、1つのパッケージに後継が2つ以上ある状態を報告します。報告が1件でもあるグラフは、止める範囲を狭める根拠に使いません。判断の記録には見つかった問題を最大20件まで残します。

1つのパッケージに2つ目の後継をつなぐ操作は、市場の側で拒否します（`evidence-control.test.mjs` の「competing successors」）。

## 5. 限界

- グラフは市場が知っている記録だけから作ります。NaFT の側の完全な依存関係は持たず、イベントが運んできた経路だけを付けます。
- 経路は説明のためのもので、1本だけを記録します。ほかの経路があっても表示しません。
- 判断の記録に残すのはグラフのハッシュ、大きさ、問題の一覧で、グラフ全体は残しません。
