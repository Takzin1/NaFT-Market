# P83 実装報告：証憑に連動する市場の制御（Project CONTINUUM）

| 項目 | 内容 |
| --- | --- |
| 読み手 | P83 の成果を確かめる人、次の段階を判断する人、審査員 |
| 目的 | P83 で実装したこと、実装しなかったこと、確かめたこと、見つけて直した問題、残る課題を示す |
| 参照するコード | 下の「変更したファイル」の表 |
| 検証の範囲 | 数値は 2026-12-07 の `npm test`、3つの E2E、`reports/continuum/` と `formal/results/` の実際の出力です |

ブランチは `feat/p83-continuum-evidence-aware-market` です。P82 のブランチ（`feat/p82-producer-distribution-japan-settlement`、PR #5、未マージ）から分けました。PR #3、#4、#5 が先にマージされる前提です。NaFT Core（`Takzin1/NaFT`）は変更していません。NaFT のコミット `28c5edcb9b249eb37ac0351dbcaaea22a5259f0b` の手元の取得物から、読み取りだけでイベントを書き出しています。

すべて研究用のサンドボックスです。合成の資産と模擬の決済の単位だけを使い、実際の価値の移動、認証済みのクレジット、銀行振込、ブロックチェーンの取引はありません。研究の結果は [P84_RESEARCH_REPORT](P84_RESEARCH_REPORT.md) にまとめています。

## 1. P82 からの変更

P82 までの市場は証憑の変更を Claim 単位で受け取り、影響のある資産を止めていました（比較の方式 C）。P83 では次のことを加えました。

- NaFT のノード単位の変更（`eiApplyChange` の結果）を受け取り、資産ごとに止める、確認だけを開く、続けるを決める制御エンジン（方式 D）。
- 証憑から注文、決済、分配、振込までの依存グラフと、止める判断の記録に付ける依存の経路。
- 見積もり、注文、決済、振込、人の判断に、どの時点の証憑の状態にもとづくかを番号（エポック）で残し、古い状態にもとづく処理を拒否または保留する仕組み。
- NaFT のイベントへの Ed25519 の署名と、鍵の登録、交代、失効。
- ジャーナルに記録したチェックポイントと、スナップショットからの回復。
- 画面の Evidence Impact Explorer（`#/impact`）と Market Research Console（`#/research`）、審査員向けのデモの E2E。
- 研究のための実験一式（A〜D の比較、Claim 100,000 までの規模の実験、TLA+ のモデル、外部の決済の確定の模擬、回復の計測）。

市場が止める処理の経路は P81 からの `suspendAsset` の1つだけです。方式 D はどの資産をこの経路に送るかを決めるだけで、止める処理そのものは変えていません。

## 2. 変更したファイル

| 分類 | ファイル |
| --- | --- |
| 依存グラフ | `packages/evidence-graph/graph.mjs`、`packages/evidence-graph/market-graph.mjs` |
| 差分の解析（規模の実験用） | `packages/evidence-graph/incremental.mjs` |
| 制御エンジン | `packages/evidence-control-engine/control.mjs` |
| 市場への組み込み、エポック | `packages/market-core/evidence-control-service.mjs`、`packages/market-core/market-service.mjs`、`packages/market-core/distribution-service.mjs` |
| 署名 | `packages/evidence-gateway/signed-transport.mjs` |
| スナップショット | `packages/market-core/snapshot.mjs` |
| NaFT のイベントの読み込み | `adapters/naft-core/node-delta.mjs`、`fixtures/naft/node-delta-bundle.synthetic.json`、`fixtures/naft/node-delta-pins.synthetic.json` |
| 外部の決済の確定の模擬 | `adapters/stablecoin/external-settlement-sim.mjs` |
| API と画面 | `apps/market-api/routes.mjs`、`server.mjs`、`main.mjs`、`sandbox-config.mjs`、`apps/market-web/app.js`、`messages-ja.js`、`index.html`、`styles.css` |
| 形式モデル | `formal/tla/ContinuumMarket.tla`、`formal/tla/checks.json`、`scripts/formal/run-tlc.mjs`、`formal/results/` |
| 実験 | `scripts/research/`（`naft-node-delta-export.mjs`、`core-abcd-experiment.mjs`、`scale-experiment.mjs`、`external-settlement-experiment.mjs`、`summarize-continuum.mjs`、`lib/`）、`scripts/bench/recovery-bench.mjs`、`reports/continuum/` |
| テスト | `tests/unit/`（`evidence-graph-control`、`incremental-engine`、`external-settlement-sim`）、`tests/integration/`（`evidence-control`、`node-delta-http`、`snapshot-recovery`）、`tests/security/signed-transport.test.mjs`、`tests/research/continuum-oracle.test.mjs`、`tests/oracle/continuum_oracle.py`、`tests/e2e/reviewer-demo.e2e.mjs` |

## 3. 実装したこと（依頼の項目との対応）

| 依頼の節 | 実装 | 文書 |
| --- | --- | --- |
| 6 依存グラフ | ノード18種類、辺8種類、逆引きの索引、最短の経路、検査、ハッシュ、止める範囲の一覧 | [EVIDENCE_DEPENDENCY_GRAPH](EVIDENCE_DEPENDENCY_GRAPH.md) |
| 7 NaFT Core との接続 | `naft-node-delta-event/1` の書き出しと読み込み、内部のイベントを受け取る API（HMAC で認証） | [INCREMENTAL_IMPACT_ANALYSIS](INCREMENTAL_IMPACT_ANALYSIS.md) |
| 8 差分の解析 | 市場の側の `IncrementalEngine`（規模の実験用）。市場の判断は NaFT の `eiApplyChange` の結果を使う | 同上 |
| 9 制御エンジン | STOP、FOLLOW_UP、CONTINUE の規則、範囲を狭めずに止める5つの条件、判断の記録 | [EVIDENCE_AWARE_CONTROL_ENGINE](EVIDENCE_AWARE_CONTROL_ENGINE.md) |
| 10 エポック | 見積もり、注文、決済、振込、判断の照合、不変条件2つ、露出の期間の通知 | [TRANSACTION_FENCING](TRANSACTION_FENCING.md) |
| 11 署名 | Ed25519、所持の証明つきの登録、交代、失効、署名なしへの後戻りの禁止 | [SIGNED_EVIDENCE_TRANSPORT](SIGNED_EVIDENCE_TRANSPORT.md) |
| 12〜14 比較と規模 | A〜D の比較、独立した正解、Python のオラクル、Claim 100,000 までの実験 | [BASELINE_COMPARISON](BASELINE_COMPARISON.md)、[SCALABILITY_REPORT](SCALABILITY_REPORT.md) |
| 15 形式モデル | TLA+ のモデル、23の検査、反例の保存 | [FORMAL_VERIFICATION_REPORT](FORMAL_VERIFICATION_REPORT.md) |
| 16、17 画面 | Evidence Impact Explorer（リスク担当者と市場の管理者）、Research Console（公開、読み取りだけ） | [MITOU_REVIEWER_DEMO](MITOU_REVIEWER_DEMO.md) |
| 18 ステーブルコイン | 送金しない外部の確定の模擬と実験。許可リストは空のまま | [STABLECOIN_SETTLEMENT](STABLECOIN_SETTLEMENT.md) の D |
| 21 審査員向けのデモ | 5つの場面の E2E、画面6枚、GIF | [MITOU_REVIEWER_DEMO](MITOU_REVIEWER_DEMO.md) |
| 障害からの回復 | チェックポイント、スナップショット（3世代）、改ざんの検出、回復の計測 | [P84_RESEARCH_REPORT](P84_RESEARCH_REPORT.md) の6章 |

API のルートは65本から76本になりました。追加したのは、内部のイベントを受け取るルート1本、リスク担当者向けの読み取り3本、管理者向けの6本（シナリオの一覧、中継、鍵の一覧、登録、退役、失効）、公開の研究の要約1本です。管理者と内部のルートは一般の利用者には使えず、`tests/security/authz-boundaries.test.mjs` が全ルートと全利用者の組み合わせで確かめています。

## 4. 実装しなかったこと

- `DECIDE_REVERIFICATION` と `RESOLVE_HELD_SETTLEMENT` の `expected_epoch` を必須にする変更（省略すると照合しない）
- 外部の決済の確定の模擬と市場の決済の接続（模擬は単独で動く）
- 人の確認のあとの、外部の決済の訂正の指示
- 市場をまたぐエポックの照合、複数のプロセスによるジャーナルの書き込み
- 鍵の配布と、署名する側の鍵の保管の仕組み
- 実在するチェーンやテストネットへの接続（許可リストは空、送信のコードはない）
- 判断までの時間の計測（人の判断の待ち時間は測っていない）

## 5. 確かめたこと

| 検査 | 結果 |
| --- | --- |
| `npm test` | 170件が成功、失敗0件（P82 の終わりは117件） |
| E2E | 市場の画面、P82 の分配、審査員向けのデモの3本 |
| 形式モデル（`npm run formal:all`） | 23の検査がすべて期待どおり。正しいモデルの5つは成立し、変異18のうち16は対象の性質の違反を見つけ、2つ（振込の層を1つか2つ外したもの）は成立した |
| A〜D の比較（`npm run research:core`） | n=100 と n=1,000 で、B と D の止めた数は正解の止めるべき数と一致し、見落としは0件。詳細は BASELINE_COMPARISON |
| 規模の実験（`npm run research:scale`） | 628の正しさの検査がすべて成功 |
| 外部の確定（`npm run research:external`） | 不変条件の違反は0件。方針ごとの結果は STABLECOIN_SETTLEMENT の D |
| 回復の計測 | スナップショットからの回復は全件の再生より速くならなかった（P84_RESEARCH_REPORT の6章） |

新しく足したテストは53件です。依存グラフと制御エンジンの単体6件、差分の解析9件、外部の確定の模擬11件、証憑の制御の結合14件、ノード単位のイベントの HTTP 1件、スナップショットの回復6件、署名4件、オラクルとの照合2件です。P82 までのテストは消しておらず、条件も緩めていません。権限の検査には新しいルートと状態を加えました。

## 6. 見つけて直した問題

- 監査の記録が記録したあとに変わりうる値を参照していた。スナップショットの符号化は共有された変更可能な参照を拒否するので、その実装のときに見つかった。監査の記録が値の凍結したコピーを持つように直し、制御の判断の理由もコピーを持つようにした。
- 形式モデルで、人の判断が見たときのエポックを持たないと、古い判断で再開できること（安全性の違反）と、古い判断で上場を廃止したまま再開しないこと（活性の違反）を、反例で確かめた。実装では判断と保留した決済の解除で現在のエポックを照合し、再開の条件に「判断のエポックが現在のもの」を入れている。`expected_epoch` を省略できる点は4章のとおり残っている。
- 形式モデルで、決済の照合を外す変異が違反するのは、モデルで約定と最初の試行を分けたためだと分かった。報告ではこの照合を実装の防御の層の1つとして書き、単独で外したときの影響は確かめていないと書いた。

## 7. 残る課題

- `expected_epoch` を必須にする（4章）。
- スナップショットからの回復を速くする。状態のハッシュを2回計算している（スナップショットの検査と、チェックポイントの再生）。
- 変更が多いときに、D を B より速くする。変更が 100% のとき、n=1,000 で D は B より遅かった。
- 方法論のバージョンだけが変わった Claim を止めるかどうかを、制度の決まりとして誰かに確かめる（BASELINE_COMPARISON の5.1）。
- 大きな設定での形式モデルの検査と、モデルと実装の対応の機械的な確かめ。

## 8. 法的・社会的な制約

- 送金、署名、チェーンへの接続のコードはありません。テストネットの許可リストは空で、発行主体と金融庁の一次資料で確かめるまで空のままにします。
- 環境変数だけで本番の決済を有効にする設定はありません。
- ハッシュや署名の一致は、観測の真正性、科学的な妥当性、権利、認証を示しません。
- 研究の推計を取引できる数量、価格、支払に変えていません。Research Console は計測した結果だけを読み取りで表示し、市場はその値を使いません。
- 公開の API と画面に、生産者の個人情報や圃場の座標は出していません。
