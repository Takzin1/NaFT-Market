# P82 実装報告：生産者への収益分配と日本向けの決済（模擬）

| 項目 | 内容 |
| --- | --- |
| 読み手 | P82 の成果を確かめる人、次の段階を判断する人、審査員 |
| 目的 | P82 で実装したこと、実装しなかったこと、確かめたこと、見つけて直した問題、残る課題を示す |
| 参照するコード | 下の「変更したファイル」の表 |
| 検証の範囲 | 数値は 2026-12-01 の `npm test`、2つの E2E、`npm run bench:p82` の実際の出力です |

ブランチは `feat/p82-producer-distribution-japan-settlement` です。P81.5 のブランチ（`docs/p81-5-yomiyasu-documentation-overhaul`、PR #4、未マージ）から分けました。PR #3 と #4 が先にマージされる前提です。NaFT Core（`Takzin1/NaFT`）は変更していません。

すべて研究用のサンドボックスです。合成の資産と合成の生産者、模擬の決済の単位（SIM-USDC、SIM-JPYC、SIM-JPY）だけを使い、実際の価値の移動、認証済みのクレジット、銀行振込、ブロックチェーンの取引はありません。

## 1. P81 からの変更

| 区分 | P81 / P81.5 | P82 |
| --- | --- | --- |
| 売却代金の行き先 | 出品者（組合）の残高まで | 組合の残高から、MRV の費用、組合の手数料、保留分、端数、生産者ごとの配分へ、決済と同じ処理の中で配る |
| 失効したとき | 資産の注文と未完了の決済を止める | さらに、その資産の未払いの分配と振込を凍結する。関係のない資産は止めない |
| 決済の単位 | SIM-USDC、SIM-JPYC | SIM-JPY（模擬の円）を追加。生産者には円で表示 |
| 支払 | なし | 模擬の振込（即時の円台帳、銀行振込の手順の模擬、模擬のトークン）。営業日、締め時刻、T+0/T+1、着金の確認、組戻し、再試行 |
| ロール | 5つ | `COOP_ADMIN`（組合の分配担当と承認者）、`PRODUCER` を追加 |
| 画面 | 7つ | 「分配の管理」「収益明細」を追加。リスクの画面に「凍結中の分配」 |
| API | 42 のルート | 65 のルート（P82 で 23 を追加。公開のルートには分配の情報なし） |
| 不変条件 | 台帳、供給量、拘束、清算、手数料、板、ジャーナル | 分配の12の条件を追加し、`invariants()` で毎回照合 |
| テスト | 86件 | 117件。ブラウザの E2E は P81 の16手順に、P82 の13手順を追加 |

## 2. 変更したファイル

| ファイル | 内容 |
| --- | --- |
| `packages/distribution-engine/distribution.mjs`（新規） | 分配の純粋な計算。ポリシーの検査、最大剰余法、保存の式の検査、ハッシュ |
| `packages/market-core/distribution-service.mjs`（新規） | 分配のコマンド11個、凍結と解除、振込、調整、明細などの表示、不変条件 |
| `packages/market-core/market-service.mjs` | ロール、状態、決済の完了・資産の停止・再開・上場廃止との接続、コマンドの表 |
| `packages/settlement-engine/business-calendar.mjs`（新規） | 営業日、締め時刻、振込日 |
| `adapters/settlement-rails/rails.mjs`（新規） | 4つの模擬の決済手段、模擬のステーブルコインの接続の形 |
| `config/calendars/jp-business-days.synthetic.v1.json`（新規） | 合成の営業日のカレンダー（バージョン 1） |
| `packages/shared/money.mjs`、`ids.mjs`、`packages/ledger-engine/ledger.mjs`、`adapters/fx/assumption-fx.mjs` | SIM-JPY、ID の種類、口座、SIM-JPY のペッグの仮定値 |
| `apps/market-api/routes.mjs`、`server.mjs`、`sandbox-config.mjs` | ルート、読み取りの処理、組合の利用者2人と生産者3人、生産者ごとのテナント |
| `apps/market-web/app.js`、`messages-ja.js`、`index.html`、`styles.css` | 2つの画面、リスクの画面の表、日本語の表示文言 |
| `tests/oracle/distribution_oracle.py`（新規） | Python の `fractions` による独立のオラクル |
| `tests/unit/distribution.test.mjs`、`rails-calendar.test.mjs`（新規） | 性質テスト、オラクルとの比較、決済手段とカレンダー、ソースの静的な検査 |
| `tests/integration/distribution.test.mjs`（新規） | 10のシナリオ、決済手段、明細の分離、ランダムな交錯 |
| `tests/recovery/distribution-recovery.test.mjs`、`fixtures/distribution-worker.mjs`（新規） | ジャーナルのすべての接頭辞からの再生、障害の注入、SIGKILL |
| `tests/security/authz-boundaries.test.mjs` | P82 の ID、状態の指紋、HTTP での分離のテスト |
| `tests/e2e/p82-distribution.e2e.mjs`（新規） | JUMP のデモの12の手順、キーボード、375px、コントラスト |
| `scripts/bench/p82-distribution-bench.mjs`（新規）、`scripts/docs/make-demo-gif.py` | ベンチマーク、P82 の GIF |
| `.github/workflows/ci.yml`、`package.json` | オラクルを必須に、P82 のベンチマークの検査と E2E を追加。バージョン 0.82.0 |
| `docs/` | 新しい文書10本と、既存の文書の更新（README、TEST_REPORT、LEGAL_AND_COMPLIANCE_BOUNDARIES、P82_PLAN、ROADMAP） |

## 3. 実装したこと（依頼の項目との対応）

| 依頼の項目 | 状態 | 詳しい説明 |
| --- | --- | --- |
| 3. 分配のドメイン（Producer、ProducerGroup、Policy、Run、Allocation、Holdback、Adjustment、Statement、PayoutInstruction） | 実装（ProducerGroup は組合のテナントで表す） | [PRODUCER_DISTRIBUTION_ENGINE](PRODUCER_DISTRIBUTION_ENGINE.md) 2章 |
| 4. BigInt、bps、最大剰余法、保存の式、負と未知と二重の拒否、Python のオラクル | 実装 | 同 3章 |
| 5. 状態（ACCRUED、RELEASABLE、FROZEN、RELEASED、ADJUSTED）と10のシナリオ | 実装 | 同 4章、7章 |
| 6. 円の台帳、銀行振込の模擬、SIM-JPYC、SIM-USDC、営業日、締め時刻、T+0/T+1、SCHEDULED、着金、組戻し、再試行、保留 | 実装（生産者への振込について。約定の受け渡しは P81 のまま即時） | [JAPAN_NATIVE_SETTLEMENT](JAPAN_NATIVE_SETTLEMENT.md) |
| 7. 模擬のステーブルコインの接続の形 | 実装（模擬だけ）。JPYC の一次資料は開けず未確認 | 同 5章、6章 |
| 8. 画面（生産者、組合、リスク） | 実装 | [P82_DEMO_GUIDE](P82_DEMO_GUIDE.md) |
| 10. API と権限 | 実装 | [P82_SECURITY_AND_INVARIANTS](P82_SECURITY_AND_INVARIANTS.md) 3章 |
| 11. 12の不変条件 | 実装 | 同 2章 |
| 12. テスト | 実装 | 5章 |
| 13. ベンチマーク | 実装 | [P82_BENCHMARK_REPORT](P82_BENCHMARK_REPORT.md) |
| 14. JUMP のデモ、画面の画像 | 実装 | [P82_DEMO_GUIDE](P82_DEMO_GUIDE.md) |
| 15〜17. 研究計画、関連研究、主張と根拠の対応、再現の手順 | 作成 | [MITOU_ADVANCED_2027_RESEARCH_PLAN](MITOU_ADVANCED_2027_RESEARCH_PLAN.md)、[RELATED_WORK_AND_NOVELTY](RELATED_WORK_AND_NOVELTY.md)、[CLAIMS_EVIDENCE_MATRIX](CLAIMS_EVIDENCE_MATRIX.md)、[RESEARCH_REPRODUCIBILITY](RESEARCH_REPRODUCIBILITY.md) |

## 4. 実装しなかったこと

- 将来の分配との相殺（回収の請求は記録だけ）
- 期間でまとめる分配（分配は約定ごと）
- 保留分の期日による自動の払い出し（組合の分配担当の操作）
- 適格請求書（インボイス）と消費税の欄（P82_PLAN 4.3）
- 生産者本人によるログインの紐付けの同意
- 約定の受け渡しの受渡日待ち（`SCHEDULED` は生産者への振込にだけある）
- 公式の祝日のデータの取り込み（所有者の判断が必要な事項）
- 方式 D（ノード単位の選択的な制御）と NaFT の `eiApplyChange` との接続
- スナップショット、複数のプロセス、外部のセキュリティ監査

## 5. 確かめたこと

| 検査 | 結果 |
| --- | --- |
| `npm test`（Node.js 22.23.4、`NFTM_REQUIRE_ORACLE=1`） | 117件がすべて成功 |
| Python のオラクルとの比較 | 1,503 件がすべて一致 |
| P81 の E2E（Chromium、Playwright 1.63.0） | 16手順がすべて成功 |
| P82 の E2E | 13手順がすべて成功。連続3回の実行で安定 |
| `npm run bench:quick`、`npm run bench:p82:quick` | 正しさの検査に合格 |
| `npm run bench:p82`（15回の試行） | すべて正しさの検査に合格 |
| `npm run openapi` のあとの `git diff --exit-code docs/openapi.json` | 差分なし |
| 変異の確認（手作業、4種類） | すべてテストか不変条件が検出 |

Node.js 20 と 24 での結果と、GitHub Actions の結果は PR の画面で確かめます。

## 6. 見つけて直した問題

| 問題 | 対応 |
| --- | --- |
| 「凍結中は支払わない」の検査を時刻で比べていたため、送金と停止が同じミリ秒だと、正しい記録を違反と判定した | コマンドの順番（監査の記録の番号）で比べるようにした |
| 訂正と上場廃止の調整で、支払済みの振込の ID が残った配分を、未完了の振込として扱いうる書き方だった | 未完了の振込だけを見る関数にした（テストを書く前の読み直しで発見） |
| 生産者の明細で、振込の指図に入った配分が「確定（振込の指図待ち）」と表示された | 指図に入った配分は振込の状態（振込予定など）を表示するようにした |
| 組合の画面が幅 375px で 92px はみ出した（決済手段の選択肢の文字列が長い） | 選択欄の幅を親に合わせる CSS を追加した |
| E2E が、知らせの表示から画面の描き直しまでの間に画面を読み、まれに失敗した | 知らせの後に通信が落ち着くのを待つようにした |
| ランダムな交錯のテストの失効のイベントが連番を飛ばし、発信元の全資産を安全側に止めていた（テストの作り方の誤り） | 別の発信元の権利の期限切れのイベントを使い、停止と再開を繰り返すようにした |
| ベンチマークの上場廃止の調整で、10,000 人のときに多くの生産者の額が0になり、調整する配分が少なかった | 約定の数量を増やし、全員の額が正になることを検査に加えた |

## 7. 残る課題

| 課題 | 理由と影響 |
| --- | --- |
| 再起動の再生が、生産者 10,000 人の規模で約 5.3 秒 | スナップショットがない。規模に比例して長くなる |
| 振込の指図の作成が、指図 20,000 件で約 1.4 秒。その間ほかのコマンドは待つ | コマンドを1つずつ実行する設計 |
| 送金済みの振込は止められない | 模擬の銀行振込の性質。送金中として記録し、人が組戻しを判断する |
| カレンダーが合成で、2026〜2027 年だけ | 公式のデータの取り込みは所有者の判断が必要 |
| JPYC の対応チェーン、コントラクト、decimals、登録番号の一次資料での確認 | この環境のネットワークの設定で開けなかった |
| 研究上の比較（方式 A、B、D との比較） | 研究計画の実験として残る |
| Firefox、Safari、実機、スクリーンリーダーでの確認 | 確かめたのは Chromium だけ |

## 8. 法的・社会的な制約

P81 の制約をすべて引き継ぎます。実際に支払う前に必要なこと（法律の専門家の確認、許認可を持つ事業者との連携、本人確認、登録簿との接続、外部のセキュリティ監査）と、知的財産と AI の支援の扱いは、[LEGAL_AND_COMPLIANCE_BOUNDARIES](LEGAL_AND_COMPLIANCE_BOUNDARIES.md) にまとめました。
