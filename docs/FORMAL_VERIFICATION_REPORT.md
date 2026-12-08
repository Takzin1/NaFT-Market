# 形式的な検証の報告（P84）

| 項目 | 内容 |
| --- | --- |
| 読み手 | 研究の主張を確かめる人、審査員、共同研究者 |
| 目的 | 市場の状態遷移を TLA+ の有限モデルで書き、どの性質を、どの前提で、どの範囲まで確かめたかを示す。モデルで確かめたことと実装で確かめたことを分けて書く |
| 参照するコード | `formal/tla/ContinuumMarket.tla`、`formal/tla/checks.json`、`scripts/formal/run-tlc.mjs`、`formal/results/` |
| 検証の範囲 | 2026-12-07 に、TLC 1.8.0（jar の SHA-256 で固定）、OpenJDK 21.0.12.1、Node.js 22.23.4、Linux（4コア）で23の検査を実行し、23の検査がすべて期待どおりの結果になりました。仕様のファイルの SHA-256 は `22d3a63f6eee9e3c24797fcfed5e63fca88a07903306fff4a07d4160e5da8e4b` です（`formal/results/summary.json`） |

この報告で「成り立つ」と書くのは、各設定の定数（資産は2つまで、1つの資産のロットは2つまで、証憑のバージョンは2つまで）の有限モデルで、到達できるすべての状態を調べた結果です。システム全体の安全性の証明ではなく、実装の正しさの証明でもありません。

## 1. モデルの範囲

モデルには、1人の買い手、1人の売り手（組合）、ロットごとに1件の生産者への配分があります。価格は 2、生産者の取り分は 1 に固定し、手数料、為替、部分約定はありません。証憑の変更は NaFT Core の側で起き、イベントとして市場に届きます。イベントは遅れる、繰り返し届く、順序が入れ替わる、のいずれも起こりえます。リスク担当者は停止中の資産の状態を見て（そのときのエポック、バージョン、適格かどうかを記録します）、再開するか上場を廃止するかを決めます。

### 1.1 状態と実装の対応

| モデルの状態 | 実装の状態（`packages/market-core`） |
| --- | --- |
| OPEN | 注文 `OPEN`、`PARTIALLY_FILLED` |
| MATCHED | 約定と決済を作り、最初の決済の試行をまだしていない状態。実装では1つのトランザクションです。モデルでは2つの段階に分けたので、実装より多くの割り込みの順序を調べます |
| SETTLEMENT_PENDING | 決済 `PENDING`、`FAILED_RETRYABLE` |
| SETTLEMENT_HELD | 決済 `ON_HOLD` |
| SETTLED | 決済 `SETTLED` |
| FROZEN | 分配の配分 `FROZEN` |
| RELEASED | 配分 `RELEASED`（振込が着金した） |
| ADJUSTED | 配分 `ADJUSTED` |

ほかに、注文の `CANCELLED`、決済の `UNWOUND`、振込の SCHEDULED（`SCHEDULED`、`FAILED_RETRYABLE`）、HELD、SENT（`SENT_AWAITING_ARRIVAL`。即時の振込もモデルでは SENT を通ります）、PAID、資産の LISTABLE、SUSPENDED、DELISTED、エポック（`epochOf`）を対応させています。

### 1.2 モデルにないもの

- 部分約定、手数料、為替、複数の買い手
- 来歴だけの変更（実装の FOLLOW_UP）。モデルではバージョンの変更をすべて資産の適格性の根拠の変更として扱い、資産を止めます
- イベントの番号の欠け。実装では欠けを見つけると、その送り元のすべての資産を止めます
- 市場全体の停止（変異 `GLOBAL_HALT` としてだけ使います）
- 振込の組戻し
- プロセスの強制終了と再起動。回復は実装のテストで確かめています（6章）
- HTTP、ログイン、テナントの分離。権限はコマンドのロールの表だけをモデルにしています

## 2. 前提

| 前提 | 内容 | 使う性質 |
| --- | --- | --- |
| イベントの配送 | 届いたイベントは何度でも配送でき、配送しないまま残すこともできます。古いバージョンと重複は無視します。新しいバージョンのイベントはいずれ届きます（弱い公平性） | 安全性は配送の順序と回数によらず調べます。公平性は活性だけで使います |
| 人の判断 | リスク担当者はいずれ状態を見て判断します（弱い公平性）。判断は、見たときのエポックを持ちます | 活性だけで使います。安全性は判断の有無と時期によりません |
| 振込の着金 | 送った振込はいずれ着金し、組戻しはありません。上場廃止の資産の凍結された配分は、いずれ調整されます | 活性だけで使います |
| 障害と回復 | モデルにはありません | 実装のテストで確かめます（6章） |
| 権限 | 実装のロールの表（`Perm`）と、それとは別に書いた仕様の表（`Allowed`）を比べます | 性質 10 |

活性の検査は `LiveSpec`（`Spec` と公平性の条件）で行い、状態の対称性と VIEW を使いません。

## 3. 性質と結果

番号は CONTINUUM の 15 章の安全性の番号です。L1 と L2 は活性の2つの文です。

| # | 求められた性質 | モデルの性質 | 正しいモデル | 違反を出した変異 |
| --- | --- | --- | --- | --- |
| 1 | 資金の保存 | `CashConserved`、`LedgerMatchesRecords`（不変条件） | 成り立つ | `share-not-deducted` |
| 2 | 資産の数量の保存 | `UnitsConserved`（不変条件） | 成り立つ | `relist-without-reserve` |
| 3 | 二重の売却の禁止 | `NoDoubleSale`（不変条件） | 成り立つ | `no-match-status-check` |
| 4 | 二重の決済の禁止 | `NoDoubleSettlement`（不変条件） | 成り立つ | `retry-settled` |
| 5 | 二重の分配の禁止 | `NoDoubleDistribution`（不変条件） | 成り立つ | `reschedule-in-flight` |
| 6 | 失効が市場に反映されたあとの新しい約定の禁止 | `MatchOnCurrentBasis`（行動の性質）、`LiveOrdersCurrent`（不変条件） | 成り立つ | `no-quote-fence`、`no-cancel-on-suspend` |
| 7 | 凍結中の支払の禁止 | `NoPayoutWhileFrozen`（行動の性質）、`FrozenNotPayable`、`ScheduledPayoutsCurrent`（不変条件） | 成り立つ | `no-payout-layers`、`no-payout-hold-impl-invariant` |
| 8 | 確定した履歴の不変 | `FinalRecordsImmutable`（行動の性質） | 成り立つ | `unwind-settled` |
| 9 | 古い版による再開の禁止 | `ResumeOnReviewedVersion`、`SettleOnCurrentBasis`（行動の性質）、`ListableOnAppliedVersion`（不変条件） | 成り立つ | `no-decision-fence`、`no-settle-fence` |
| 10 | 権限のない状態の変更の禁止 | `Authorized`（行動の性質） | 成り立つ | `no-rbac` |
| L1 | 必要な再確認が終わり、権利の状態が有効なら、取引を再開できる | `EligibleAssetResumes`、`SuspensionEnds`（活性） | 成り立つ | `no-decision-fence-liveness` |
| L2 | 無関係な資産の取引が不必要に止まり続けない | `UnaffectedAssetListable`（不変条件。証憑が変わっていない資産は一度も止まらない）、`FreezeEnds`（活性） | 成り立つ | `global-halt`、`no-unfreeze` |

`EligibleAssetResumes` は「適用した最新のバージョンが最後のバージョン（`MaxVer`）で、かつ適格なら、止まっている資産はいずれ取引できる状態に戻る」という形です。証憑が変わり続けるあいだの再開は求めていません。

### 3.1 正しいモデルの検査

| 検査 | 設定 | 調べた状態（重複を除く） | 時間 |
| --- | --- | --- | --- |
| `safety-two-assets` | 資産2つ、ロット1つ、バージョン1つ、対称性あり | 50,086 | 6.6 秒 |
| `safety-two-lots` | 資産1つ、ロット2つ、バージョン2つ | 68,496 | 6.8 秒 |
| `authorization` | 資産1つ、ロット1つ、バージョン2つ、VIEW なし | 10,633 | 1.3 秒 |
| `liveness` | 同上、公平性あり | 10,633 | 4.3 秒 |
| `safety-deep` | 資産2つ、ロット1つ、バージョン2つ、対称性あり | 10,091,278（深さ 35） | 395.6 秒（4コア） |

安全性の検査では `last`（直前の動作と役割）を除いた状態で同じ状態を見分けます（`StateView`）。どの遷移も `last` を読まないので、この見分け方は `Authorized` のほかの性質には影響しません。`Authorized` は `last` を使うので、VIEW なしの設定で調べます。

## 4. 反例（変異による検査）

性質が実際に違反を見つけられることを確かめるため、モデルの一部を外した変異を18個作りました。16個は目標の性質に違反し、2個は違反しないことを期待します。反例の全体は `formal/results/<検査名>.txt` にあります。

| 変異 | 外したもの | 目標の性質 | 結果 | 反例の長さ |
| --- | --- | --- | --- | --- |
| `share-not-deducted` | 売り手への入金から生産者の取り分を引く処理 | `CashConserved` | 違反 | 4 状態 |
| `relist-without-reserve` | 再出品のときの売り手の数量の引き当て | `UnitsConserved` | 違反 | 6 状態 |
| `no-match-status-check` | 約定の前の注文の状態の確認（ロット2つの設定） | `NoDoubleSale` | 違反 | 5 状態 |
| `retry-settled` | 決済済みの再試行の拒否 | `NoDoubleSettlement` | 違反 | 5 状態 |
| `reschedule-in-flight` | 送金中の振込を再開のときに除く処理 | `NoDoubleDistribution` | 違反 | 11 状態 |
| `no-quote-fence` | 見積もりのエポックの照合 | `MatchOnCurrentBasis` | 違反 | 8 状態 |
| `no-cancel-on-suspend` | 停止のときの注文の取り消し | `MatchOnCurrentBasis` | 違反 | 7 状態 |
| `no-payout-hold` | 停止のときの振込の保留（3層のうち1層） | `NoPayoutWhileFrozen` | 違反なし（期待どおり） | — |
| `no-payout-hold-no-exec-check` | 上の1層と、振込の実行の直前の確認（3層のうち2層） | `NoPayoutWhileFrozen` | 違反なし（期待どおり） | — |
| `no-payout-layers` | 振込を止める3層すべて | `NoPayoutWhileFrozen` | 違反 | 8 状態 |
| `no-payout-hold-impl-invariant` | 停止のときの振込の保留 | `ScheduledPayoutsCurrent` | 違反 | 7 状態 |
| `unwind-settled` | 決済済みの巻き戻しの拒否 | `FinalRecordsImmutable` | 違反 | 5 状態 |
| `no-settle-fence` | 決済の試行のときのエポックの照合 | `SettleOnCurrentBasis` | 違反 | 8 状態 |
| `no-decision-fence` | 人の判断のエポックの照合 | `ResumeOnReviewedVersion` | 違反 | 7 状態 |
| `no-rbac` | 再開の判断と保留の解決のロールの制限 | `Authorized` | 違反 | 5 状態 |
| `global-halt` | 資産ごとの停止（1つの変更で全資産を止める） | `UnaffectedAssetListable` | 違反 | 3 状態 |
| `no-unfreeze` | 再開のときの凍結の解除 | `FreezeEnds` | 違反 | 13 状態 |
| `no-decision-fence-liveness` | 人の判断のエポックの照合 | `EligibleAssetResumes` | 違反 | 8 状態 |

`no-match-status-check` は、ロット1つの設定では違反が出ません。買い手の資金がロット1つ分しかないため、状態の確認がなくても2回目の約定ができないからです。そのためロット2つの設定で調べます。

## 5. 分かったこと

1. 凍結中の支払は、停止のときの振込の保留、振込の実行の直前の確認、振込のエポックの照合、の3つの層で防いでいます。1つか2つの層を外しても `NoPayoutWhileFrozen` は成り立ち、3つとも外すと違反します。停止のときの保留だけを外すと、支払は起きなくても、実装と同じ名前の不変条件 `SCHEDULED_PAYOUT_STALE_EPOCH`（モデルでは `ScheduledPayoutsCurrent`）が違反を知らせます。
2. 決済の試行のときのエポックの照合（`no-settle-fence`）が違反を防ぐのは、モデルで約定と最初の試行を分けたからです。実装では2つは1つのトランザクションで、停止は保留中と再試行待ちの決済を `ON_HOLD` にします。実装では、この照合は防御の層の1つとして働きます。照合だけを外した実装で問題が起きるかは確かめていません。
3. 人の判断のエポックの照合を外すと、2つの問題が起きます。担当者が見たあとに届いた新しいバージョンを見ないまま再開できること（安全性の違反、7 状態）と、担当者が適格でないバージョン 1 を見たあとに適格なバージョン 2 が届き、バージョン 1 にもとづく判断で上場が廃止され、そのあと再開しないこと（活性の違反、8 状態）です。
4. 全体の停止（`global-halt`）は、証憑が変わっていない資産を止めます（3 状態の反例）。比較の方式 A が関係のない取引を止めることを、モデルの上で示した例です。
5. 実装との差があります。実装の `DECIDE_REVERIFICATION` と `RESOLVE_HELD_SETTLEMENT` は `expected_epoch` を省略でき、省略すると照合しません（`assertEpoch`）。モデルの判断は見たときのエポックをつねに持ちます。実装では新しいイベントごとに再確認の要求を作り、止める理由の要求が1つでも残っていれば再開しません。この仕組みがモデルの照合と同じ働きをするかは、モデルでは確かめていません。`expected_epoch` を必須にする変更は残課題です。

## 6. モデルで確かめたことと実装で確かめたこと

| 性質 | モデル（TLC、有限の設定） | 実装（テスト、合成のデータ） |
| --- | --- | --- |
| 1、2 保存 | 3.1 の全設定で成り立つ | 台帳の不変条件の照合を、P82 の600操作のランダムな交錯で毎操作のあとに実行（`tests/integration/distribution.test.mjs`）。分配の保存の式は Python のオラクルと 1,503 件を照合 |
| 3〜5 二重の処理 | 成り立つ | 冪等性のキー、決済の状態の確認、振込の状態の確認（`tests/integration/market-service.test.mjs`、`distribution.test.mjs`） |
| 6 失効のあとの約定 | 成り立つ | 失効と約定・決済の競合（`tests/integration/revocation-races.test.mjs`）、エポックの照合（`tests/integration/evidence-control.test.mjs`） |
| 7 凍結中の支払 | 成り立つ | 両方の順序の競合、不変条件 `DIST_PAID_WHILE_FROZEN`（P82） |
| 8 確定した履歴 | 成り立つ | 封印のハッシュ、`DIST_RELEASED_RECORD_CHANGED`、ジャーナルのハッシュの連鎖 |
| 9 古い版による再開 | 成り立つ（判断はつねにエポックを持つ） | 古い見積もりと古い判断の拒否、保留した決済は現在のエポックでの判断でだけ解除（`evidence-control.test.mjs`）。`expected_epoch` は省略できる（5章の5） |
| 10 権限 | 成り立つ（ロールの表どうしの比較） | 全ルート × 全利用者の権限の検査（`tests/security/authz-boundaries.test.mjs`） |
| L1、L2 活性 | 公平性の前提のもとで成り立つ | 再開と関係のない資産の継続の結合テスト、E2E の手順。時間の上限は確かめていない |
| 障害からの回復 | モデルにない | ジャーナルのすべての中断点からの再生、SIGKILL、スナップショットの改ざんの注入（`tests/recovery/`、`tests/integration/snapshot-recovery.test.mjs`） |

どちらでも確かめていないこと：大きな設定（資産3つ以上、バージョン3つ以上）での成立、モデルと実装の対応の機械的な証明（対応は人が書いた表です）、複数のプロセスが同時に書く場合（市場は1つのプロセスがジャーナルを持ちます）。

## 7. 再現の手順

| 目的 | コマンド | 期待する結果 |
| --- | --- | --- |
| jar の取得 | `node scripts/formal/run-tlc.mjs --download --tier quick` | `.cache/tla2tools.jar` に保存し、SHA-256 を照合します。既に jar がある場合は `TLA2TOOLS_JAR` で場所を渡します |
| 速い検査（22件） | `npm run formal` | 22件がすべて期待どおり。この環境では、TLC の実行時間の合計が 35.1 秒 |
| すべての検査（23件） | `npm run formal:all` | 23件がすべて期待どおり。`safety-deep` に約7分（4コア） |
| 1件だけ | `node scripts/formal/run-tlc.mjs --only mutant-no-quote-fence --no-write` | 反例を表示します |

Java 11 以上が必要です（Java 21 で確かめました）。検査ごとの設定ファイルは実行のたびに一時ディレクトリに作り、結果の記録から時刻のような実行ごとに変わる行を除いて `formal/results/` に書きます。期待と違う結果が1件でもあれば、終了コードは 1 です。

## 8. 限界

- 結果は各設定の定数の範囲だけで成り立ちます。資産、ロット、バージョンの数を増やした場合について、何も示していません。
- モデルと実装の対応は人が書いた表で、モデルからコードを作ったわけでも、精密化の証明をしたわけでもありません。モデルが実装と違う動きをする所があっても、検査では見つかりません（5章の5は、読み比べて見つけた差です）。
- 活性は2章の公平性の前提のもとでだけ成り立ちます。人がいつまでも判断しない、イベントがいつまでも届かない、という場合は前提の外です。
- 有限状態モデルの検証を、システム全体の完全な安全性の証明とは表現しません。
