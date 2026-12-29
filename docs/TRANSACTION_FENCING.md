# 証憑のエポックによる取引の照合（P83）

| 項目 | 内容 |
| --- | --- |
| 読み手 | 市場の実装を読む開発者、研究の主張を確かめる人 |
| 目的 | 見積もり、注文、決済、振込、人の判断が、どの時点の証憑の状態にもとづくかを記録し、古い状態にもとづく処理を拒否または保留する仕組みを示す |
| 参照するコード | `packages/market-core/evidence-control-service.mjs`（`epochOf`、`bumpEpoch`、`assertEpoch`、`epochInvariants`）、`packages/market-core/market-service.mjs`、`packages/market-core/distribution-service.mjs` |
| 検証の範囲 | `tests/integration/evidence-control.test.mjs` のエポックの2件、`tests/integration/fenced-execution.test.mjs`（7節）、E2E の審査員デモの手順4、形式モデルの性質 6、7、9（[FORMAL_VERIFICATION_REPORT](FORMAL_VERIFICATION_REPORT.md)） |

## 1. エポック

資産ごとに2つの番号を持ちます。

| 番号 | 上がるとき | 照合に使うか |
| --- | --- | --- |
| 適格性のエポック（`epochOf`） | 資産を止めたとき、再開したとき | 使う |
| 来歴のエポック（`provenanceEpochOf`） | 来歴だけの変更で確認を開いたとき | 使わない |

エポックが上がるたびに、時刻、種類、理由を履歴に残します（最新の50件）。

## 2. 照合する所

| 記録 | 作るときに残す値 | 照合する所 | 合わないとき |
| --- | --- | --- | --- |
| 見積もり | `asset_epoch` | 見積もりを使った注文 | `QUOTE_STALE_EPOCH`（409）で拒否 |
| 注文 | `asset_epoch` | 停止のときに出ている注文はすべて取り消すので、出ている注文はつねに現在のエポック | 不変条件 `LIVE_ORDER_STALE_EPOCH` が違反を報告 |
| 決済 | `asset_epoch` | 決済の試行 | `ON_HOLD`（理由 `EVIDENCE_EPOCH_CHANGED`）にし、通知を出す |
| 保留した決済の解除 | 解除の判断で現在のエポックを付け直す | 解除の判断 | `expected_epoch` があれば `STALE_EVIDENCE_EPOCH`（409）で拒否 |
| 振込 | `asset_epoch` | 振込の実行 | `HELD`（理由 `EVIDENCE_EPOCH_CHANGED`）にする。不変条件 `SCHEDULED_PAYOUT_STALE_EPOCH` |
| 凍結の解除 | 再開のときに、保留した振込に現在のエポックを付け直す | — | — |
| 再確認の判断 | — | 判断 | `expected_epoch` があれば `STALE_EVIDENCE_EPOCH`（409）で拒否 |

保留した決済は、リスク担当者が現在のエポックで解除の判断を記録したときだけ、再び試行できます。止める前の見積もりは再開したあとでも使えません。

## 3. 照合が必要な理由

失効を受けて資産を止め、人が確かめて再開すると、資産は同じ ID のまま取引できる状態に戻ります。状態の名前（取引できる）だけを見ると、止める前の見積もりや、止める前に約定した決済を、再開のあとにそのまま進められてしまいます。エポックは、記録がどの時点の判断にもとづくかを番号で残し、別の時点のものを区別します。分散したロックの fencing token や Chubby の sequencer と同じ考え方です（[RELATED_WORK_AND_NOVELTY](RELATED_WORK_AND_NOVELTY.md)）。

## 4. 外の事実と市場の受け取りのあいだ

NaFT の側で証憑が変わった時刻（`occurred_at`）と、市場がイベントを受け取った時刻のあいだに成立した約定は、市場がまだ知らなかったので取り消しません。約定ごとに通知（`EXPOSURE_WINDOW_TRADE`）を出し、取引の記録は変えません。

## 5. 形式モデルとの関係

TLA+ のモデルでは、見積もりの照合、停止のときの注文の取り消し、決済の照合、人の判断の照合を1つずつ外した変異で、それぞれ性質の違反を見つけました。振込は3つの層（停止のときの保留、実行の直前の確認、振込のエポックの照合）で守っていて、3つとも外したときだけ違反しました。

## 6. 限界と残課題

- 実行バージョン4では `DECIDE_REVERIFICATION` と `RESOLVE_HELD_SETTLEMENT` の `expected_epoch` を省略できます。省略すると照合しません。実装では新しいイベントごとに再確認の要求を作り、止める理由の要求が残っていれば再開しません。実行バージョン5では `expected_epoch` が必須です（7節）。サンドボックスの既定の動作をバージョン5にするかは、所有者の確認事項として残っています。
- エポックは1つの市場の中の番号です。市場をまたぐ照合はありません。
- 外部の決済（ステーブルコインなど）はエポックで巻き戻せません。外部の決済の扱いは [STABLECOIN_SETTLEMENT](STABLECOIN_SETTLEMENT.md) の外部の確定の節にあります。

## 7. 実行バージョン5

設定に `fencing: 'REQUIRED'` がある市場と、バージョン5の行を含むジャーナルを開いた市場は、新しいコマンドを実行バージョン5で実行します（[ADR-0005](adr/0005-fenced-execution-version.md)）。バージョン5では照合が次のように変わります。

| 判断 | バージョン4 | バージョン5 |
| --- | --- | --- |
| 再確認の判断（`DECIDE_REVERIFICATION`） | `expected_epoch` を省略できる | `expected_epoch` がなければ `FENCE_REQUIRED:expected_epoch`（428）で拒否 |
| 保留した決済の解除と巻き戻し（`RESOLVE_HELD_SETTLEMENT`） | `expected_epoch` を省略できる | `expected_epoch` がなければ428で拒否。解除（`RELEASE`）は、資産に結びついたクレジットが係争中か無効なら `CREDIT_RIGHTS_NOT_RESTORED`（409）で拒否 |
| クレジットの証憑の更新、遷移の依頼、職員の判断 | `expected_revision` を省略できる | `expected_revision` がなければ `FENCE_REQUIRED:expected_revision`（428）で拒否 |
| 2人で決める遷移の承認 | 提案のあとに記録が変わっても承認できる | 提案のときのリビジョンと違えば `CREDIT_APPROVAL_STALE`（409）で拒否し、提案した人が提案し直す |

画面（`apps/market-web/app.js`）は、再確認の判断と保留した決済の解除のときに、表示したときのエポック（`current_epoch`）を `expected_epoch` として送ります。そのため既定の市場（バージョン4）でも、表示のあとにエポックが進めば `STALE_EVIDENCE_EPOCH`（409）で拒否します。
