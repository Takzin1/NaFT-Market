# 証憑に連動する制御エンジン（P83）

| 項目 | 内容 |
| --- | --- |
| 読み手 | 市場の実装を読む開発者、リスク担当者の業務を設計する人、審査員 |
| 目的 | NaFT のノード単位の変更のイベントから、資産ごとに止める、確認だけを開く、続けるを決める規則と、安全側に倒す条件を示す |
| 参照するコード | `packages/evidence-control-engine/control.mjs`、`packages/market-core/evidence-control-service.mjs` |
| 検証の範囲 | `tests/unit/evidence-graph-control.test.mjs`（制御の3件）、`tests/integration/evidence-control.test.mjs`（14件）、`tests/integration/node-delta-http.test.mjs`、E2E の審査員デモの手順2 |

## 1. 流れ

`INGEST_NODE_DELTA_EVENT`（内部のイベントの送り元のロールだけが実行できます）は、次の順に処理します。

1. スキーマを検査する（`naft-node-delta-event/1`）。同じ Claim の行が2つある場合は拒否する。
2. 署名を検査する。ノード単位のイベントの鍵が1つでも登録されていれば、署名のないイベントを拒否する（[SIGNED_EVIDENCE_TRANSPORT](SIGNED_EVIDENCE_TRANSPORT.md)）。
3. 重複を除く。同じイベント ID で内容が違うものは拒否する。
4. 送り元ごとのイベントの番号を確かめる。
5. 純粋な関数 `decideNodeDelta` で、送り元のすべての資産について判断する。
6. STOP は既存の `suspendAsset` の経路（注文の取り消し、決済の保留、分配と振込の凍結）だけで実行する。FOLLOW_UP は止めずに来歴の確認の要求を開く。CONTINUE は何もしない。
7. 判断の記録（経路、実際に起きた変化、エポックの前後、グラフのハッシュ、署名の鍵）を作り、記録のハッシュを付けて監査の記録に残す。

制御エンジンは状態を変えません。止める処理の経路は1つだけで、P81 と P82 の Claim 単位の制御（方式 C）と同じ `suspendAsset` を使います。

## 2. 判断の規則

| NaFT の分類 | 条件 | 判断 | 理由の記録 |
| --- | --- | --- | --- |
| 行がない | 変更されたノードから届かない | CONTINUE | `NOT_REACHABLE_FROM_CHANGED_NODES` |
| `NO_OP` | — | CONTINUE | `NO_OP` |
| `SEMANTIC_CHANGE` | — | STOP | `SEMANTIC_CHANGE`、失効のイベントなら `EVIDENCE_REVOKED` |
| `PROVENANCE_ONLY` | 評価の状態が変わらず、自動の評価（`AUTO_REEVALUATED`）だった | FOLLOW_UP | `PROVENANCE_ONLY` |
| `PROVENANCE_ONLY` | 評価の状態が変わった | STOP | `STATUS_CHANGED_ON_PROVENANCE_ROW` |
| `PROVENANCE_ONLY` | 評価に人の判断が要った | STOP | `HUMAN_DECISION_BINDING_STALE` |
| 知らない分類 | — | STOP | `UNKNOWN_CLASSIFICATION:<値>` |

STOP の資産には再開の条件を付けます。後継のパッケージをつなげること（意味が変わった場合）、番号の欠けが埋まること（欠けの場合）、資産の証憑が適格であること、人の判断が記録されていること、判断のエポックが現在のものであること、です。

## 3. 範囲を狭めずに止める条件

次の場合、範囲を狭めずに止めます。

| 条件 | 止める範囲 | 理由の記録 |
| --- | --- | --- |
| イベントの番号に欠けがある | その送り元のすべての資産 | `EVENT_SEQUENCE_GAP` |
| 解析が完全でない（`complete` が true でない） | 同上 | `INCOMPLETE_ANALYSIS` |
| 解析のエンジンのバージョンを知らない | 同上 | `UNKNOWN_ANALYSIS_ENGINE` |
| 資産の Claim が解析の対象に入っていない | その資産 | `CLAIM_NOT_COVERED_BY_ANALYSIS` |
| 解析の前提のパッケージが市場の記録と違う | その資産 | `ANALYSIS_BASE_PACKAGE_MISMATCH` |

市場全体の停止はこのエンジンからは行いません（方針 `NEVER_FOR_BOUNDED_SOURCE`）。止める範囲はイベントの送り元の資産に限ります。

## 4. 確認だけを開く場合（FOLLOW_UP）

来歴だけの変更では、資産を止めずに来歴の確認の要求（`PROVENANCE_FOLLOW_UP`、止めない要求）を開き、来歴のエポックを1つ上げます。来歴のエポックは取引を止める照合には使いません。検証された後継のパッケージがつながると、要求は自動で閉じます。同じ変更を方式 C で扱うと資産は止まります（`evidence-control.test.mjs` の S02）。

## 5. 判断の記録

判断の記録（`nftm-control-decision/1`）には、方針のバージョン、イベントとスキーマのバージョン、NaFT のコミット、変更のハッシュ、資産ごとの判断と理由と再開の条件、実際に取り消した注文や保留した決済、凍結した配分の数、エポックの前後、依存の経路、グラフのハッシュと問題、署名の鍵の ID を残します。記録全体のハッシュを付け、ジャーナルから作り直した市場で同じ記録が再現されることをテストで確かめています。

イベントの外の事実が起きた時刻（`occurred_at`）より後で、市場がイベントを受け取る前に成立した約定には、取引の記録を変えずに通知（`EXPOSURE_WINDOW_TRADE`）を出します。

## 6. 限界

- 判断は NaFT の分類を信頼します。分類の誤りを市場の側で見つける手段は、範囲を狭めずに止める条件（3章）だけです。
- 方法論のバージョンだけが変わった Claim は FOLLOW_UP になります。これを止めるべきかは制度の決まりで、この研究では決めていません（[BASELINE_COMPARISON](BASELINE_COMPARISON.md) の5.1）。
- 再開は人の判断によります。判断までの時間は測っていません。
