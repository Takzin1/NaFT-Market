# 脅威のモデル（PROJECT VERITAS）

| 項目 | 内容 |
| --- | --- |
| 読み手 | セキュリティを確かめるエンジニア、購入を判断する人の確認の手順を作る人、審査員 |
| 目的 | PROJECT VERITAS の Gate B から Gate H で足した権利の記録、鍵と署名、買い手の検証、再検証の方法、判断材料について、守る対象、信頼の境界、脅威、対策、残るリスクを並べる |
| 参照するコード | 各行の「確かめたテスト」の列。設計は [RIGHTS_ASSURANCE_MODEL](RIGHTS_ASSURANCE_MODEL.md)、[CRYPTOGRAPHIC_TRUST_MODEL](CRYPTOGRAPHIC_TRUST_MODEL.md)、[BUYER_VERIFICATION_V3](BUYER_VERIFICATION_V3.md)、[BENCHMARK_REPORT](BENCHMARK_REPORT.md)、[FORMAL_VERIFICATION_REPORT](FORMAL_VERIFICATION_REPORT.md) |
| 検証の範囲 | 対策は 2026-12-29 の自動テストと TLA+ の有限のモデルで確かめた範囲です。データ、登録簿、鍵、時刻はすべて合成か模擬です。残るリスクの欄は、対策しても防げないこと、または対策していないことです |

これまでの脅威の表（T1〜T27）は [docs/THREAT_MODEL.md](../THREAT_MODEL.md) にあり、ここでは書き換えません。この文書の番号は V1 から始め、これまでの表の項目のうち VERITAS で状態が変わったものは4章に書きます。

## 1. 守る対象

- クレジットの記録の10の層（研究の主張から係争の記録まで）と、層ごとの状態
- 登録簿の明細の照合の記録と、食い違いの指紋
- 信頼の領域ごとのアンカー、鍵の証明書、鍵の履歴
- ジャーナルのチェックポイントの文と、その署名
- 署名した買い手のパッケージと、買い手が別に集めた材料（鍵の一覧、ピン、登録簿の明細、原本、検証の文）
- 判断材料の記録（判断の欄は未決のまま）
- 再検証の方法が決める保留と追跡

## 2. 信頼の境界

| 境界 | 内容 |
| --- | --- |
| 市場と買い手 | パッケージは市場の API から届く。同じ応答で届いた公開鍵やアンカーは、市場を握る人が一緒に差し替えられる |
| 買い手と登録簿、登録者、検証者 | 買い手は明細、原本、検証の文を市場の外から集める。どの経路で届いたかは、買い手が書く経路の名前でしか表せない |
| アンカーと検証する人 | アンカーは検証する人がほかの経路で固定した公開鍵。アンカーの秘密鍵は市場に置かない |
| 市場と市場の外の署名者 | チェックポイントの秘密鍵は市場の外の署名者が持つ。市場は署名していない文だけを返す |
| 時刻 | 信頼できる外部のタイムスタンプ局はない。署名した時刻は署名した人の申告で、模擬の局の時刻は模擬と記録する |
| 再検証の方法と市場 | Gate E の4つの方法はベンチマークとテストだけで動き、`MarketService.execute` の経路にはつないでいない |

## 3. 脅威と対策

| # | 脅威 | 対策 | 確かめたテスト | 残るリスク |
| --- | --- | --- | --- | --- |
| V1 | 提案のあとで記録が変わったのに、古い提案を承認して遷移を起こす | 実行バージョン5で承認を記録の `revision` に結び付け、変わっていれば `CREDIT_APPROVAL_STALE` で拒む | `tests/integration/fenced-execution.test.mjs`、TLA+ の `ApprovalOnUnchangedRecord` | 既定は実行バージョン4のままで、バージョン4では承認を `revision` に結び付けない |
| V2 | 古いエポックの判断で取引を再開する | バージョン5では `expected_epoch` を省略すると拒む（428） | 同上、TLA+ の `ResumeOnCurrentEpoch` | バージョン4では省略するとエポックを照合しない。市場全体の再開（`RESUME_MARKET`）には照合する番号がない |
| V3 | 古い明細や一部だけの明細で、指摘や取引の停止を解除する | 照合のバージョン2で明細の番号、時点、取得した時刻、項目の数を確かめ、`FULL` の明細だけが解除できる | `tests/integration/rights-assurance.test.mjs`、TLA+ の `KnownDifferenceNeverTraded` | バージョン1の `RECONCILE_CREDIT_REGISTRY` は残っており、2日前の明細でも指摘を解除できる。明細の最大の古さの既定（24時間）は仮定の値 |
| V4 | 同じ食い違いが続くたびに指摘が増え、人が確かめる量が膨らむ | 指紋で `FIRST_DETECTED`、`CONTINUING`、`RESOLVED`、`RECURRED` を分け、続くあいだは新しい指摘を開かない | `tests/unit/reconciliation-v2.test.mjs` | 指紋は登録簿の参照番号のハッシュを含むため、登録簿が参照番号を変えると別の食い違いとして数える |
| V5 | 二重発行、二重計上、二重移転 | 3つの検査を別々に行い、結果を分け合わない。番号の抜けや遅延は FAIL にせず UNKNOWN にする | `tests/unit/claim-ledger.test.mjs`、TLA+ の `MarketFollowsRegistry` | 市場の記録から作る入力の番号は合成のもので、実在の登録簿のシリアルの体系と対応しない。市場の検査（`claim_checks`）は市場の記録だけを見る |
| V6 | 登録簿の応答の再送、同じ ID で違う内容の応答 | 同じ応答は `DUPLICATE_EVENT_IGNORED` で何も変えず、同じ ID で違う内容は `EVENT_ID_REUSED_WITH_DIFFERENT_CONTENT` で拒む | `tests/integration/credit-rights.test.mjs`（Gate G で1件追加） | 登録簿のイベントは内部の HMAC 鍵で署名し、この鍵を持つ人は応答を作れる（T19） |
| V7 | ある領域の鍵で別の領域の文に署名する | 1つの鍵は1つの領域と1つの用途にだけ属する。用途が違う署名は拒む | `tests/unit/trust-infrastructure.test.mjs` | 市場が署名を確かめるのは NaFT の差分イベントだけ |
| V8 | 権限のない人が鍵を登録する、交代させる | アンカーの証明書と、1回だけ使える承認の番号を求める。アンカーの鍵を通常の鍵として登録できない | `tests/integration/trust-keys.test.mjs`、TLA+ の `CertifiedOnlyWithCertificate` | 役割だけで登録する `REGISTER_SIGNING_KEY` が残っており、証明書のない鍵が有効になる（TLA+ の限界の検査で確かめた） |
| V9 | 失効した鍵で署名する | 失効した鍵の署名は受け付けない | 同上、TLA+ の `NoAcceptanceByRevokedKey` | 買い手が失効より前に取得した鍵の履歴では、その鍵は有効に見える。失効にはアンカーの署名が要らず、ロールを持つ人は鍵を失効させて受け付けを止められる |
| V10 | 退役した鍵を手に入れた人が、退役より前の時刻を申告して署名する | 退役した鍵の署名は申告の時刻で受け付けるが、`ACCEPTED_RETIRED_KEY_ON_CLAIMED_TIME` を返し、Buyer Verification v3 は人の確認に回す | `tests/integration/trust-keys.test.mjs`、`tests/integration/buyer-verification-v3.test.mjs` | 信頼できる外部のタイムスタンプがないため、本当の時刻は分からない（TLA+ の限界の検査で確かめた） |
| V11 | パッケージと同じ経路で届いた公開鍵で、独立した信頼に達したと見せる | 同じ経路のアンカーは `SAME_CHANNEL_AS_ARTIFACT` で独立と扱わない。経路を書いていなければ `CHANNEL_UNDECLARED` | `tests/integration/trust-verifier.test.mjs` | 経路の名前は買い手が書く値で、本当に別の経路で届いたかは確かめられない |
| V12 | 署名したチェックポイントの分岐、巻き戻し、抜け | 同じ番号の違う文（`CHECKPOINT_FORK`）、固定した文より前（`CHECKPOINT_ROLLBACK_BELOW_PINNED`）、抜け（`INCOMPLETE`）を見分ける | `tests/unit/trust-infrastructure.test.mjs`（300組） | 公開のログもほかの検証者と先頭を比べる仕組みもなく、検証者に見せていない別の鎖は分からない。チェックポイントとパッケージを結び付ける方法はまだない |
| V13 | ハッシュの一致だけで、原本の内容を確かめたと見せる | パッケージの中の写しだけなら `EVIDENCE_INCLUDED_COPIES_ONLY` で `provenance` を PASS にしない。原本を渡したときだけ内容を比べる | `tests/integration/buyer-verification-v3.test.mjs` | 合成の場面と審査員向けのデモの原本は、市場の証拠の記録から写したもので、別の経路から取り寄せていない |
| V14 | 1つの観点の PASS を購入の適格性と受け取る | 7つの観点を別々に返し、適格性は7つすべての PASS と出品中の記録のときだけ PASS。それ以外は人の確認が要る | `tests/unit/buyer-v3-eligibility.test.mjs`（546,875 通り） | 適格性の PASS も購入の判断ではない。読み違えを防ぐのは画面と文書の説明に頼る |
| V15 | 償却済みの記録を出品し直す、もう一度移す | 償却と無効の記録は `never_purchasable` で、ほかの結果によらず FAIL。市場は償却済みの再出品を拒む | 場面 S8、TLA+ の `RetiredIsFinal` | 市場の外で行われた移転は、次の明細まで分からない（TLA+ の限界の検査 `limit-outside-change`） |
| V16 | 署名の鍵を持つ人が、検出できない値を変えて署名し直す | 902 個の値のうち 815 個を検出する。検出できない 87 個は分類してテストで固定した | `tests/integration/buyer-v3-mutation.test.mjs` | `ENGINE_INTERNAL` の76個と `SIGNER_STATEMENT` の14個のうち形の正しい値は検出できない。取引の ID、数量、価格、時刻は署名者の申告のまま |
| V17 | 不明な値を一律に拒み、必要のない停止を増やす | データで決まらないものは UNKNOWN のまま返し、FAIL にしない。明細に含まれない項目から `MISSING_IN_REGISTRY` を結論しない | `tests/unit/claim-ledger.test.mjs`、TLA+ の `UnknownIsNotFailure` | UNKNOWN が多いと人の確認が増える。その手間は測っていない |
| V18 | 判断材料を、道具が出した購入の判断と受け取る | 判断の欄は `UNDECIDED` のまま、`made_by_tool` は偽。操作を並べるだけで順位を付けない | `tests/integration/buyer-decision-scenarios.test.mjs`、`tests/e2e/buyer-decision-web.e2e.mjs` | 人がどう読むかは確かめていない（[CUSTOMER_POC_PROTOCOL](CUSTOMER_POC_PROTOCOL.md) の計画だけ） |
| V19 | 秘密鍵がリポジトリ、ログ、監査のパッケージに残る | 秘密鍵は実行時に作り、書き出さない。場面の鍵は公開のラベルから作り、何も守らないと明記する | `tests/integration/veritas-judge-demo.test.mjs`（データの中に秘密鍵の文字列とローカルのパスがない）、Gate E から Gate H の差分の検索で0件 | 場面の鍵はだれでも作れる。本番の鍵の保管は扱っていない |
| V20 | 再検証の方法が必要な保留を見逃す、必要のない保留を出す | 全件の計算し直し（A）を正解とし、ほかの方法の決定を照合する | `tests/unit/adaptive-reverification.test.mjs`、[BENCHMARK_REPORT](BENCHMARK_REPORT.md) の4章 | 合成のプログラムでは見逃しは0件だが、静的な依存（B）は必要のない保留を出す。D の費用のモデルは、100,000件以上で時間を実際の半分以下に見積もる条件がある。市場の経路にはつないでいない |
| V21 | 審査員向けのデモのデータを書き換えて、違う結果を見せる | `--check` で保存したファイルに写したコマンドをもう一度実行し、保存した報告と比べる。作り直したファイルとも比べる | `tests/integration/veritas-judge-demo.test.mjs`（値を1つ変えると失敗する） | `trust-bundle.json` は市場が承認の ID を乱数で決めるため、作り直したものとは比べない。報告は比べる |
| V22 | 差し替えた `tla2tools.jar` で形式検証に成功したと見せる | チェックサムの照合を残し、固定値と合わない jar は実行の前に拒む。確かめられない jar での結果は成功に数えない | `scripts/formal/run-tlc.mjs`、[FORMAL_VERIFICATION_REPORT](FORMAL_VERIFICATION_REPORT.md) の1章 | 固定した jar はもう配られておらず、CI の `formal` は失敗のまま |

## 4. これまでの表の項目の現在の状態

| これまでの項目 | これまでの残るリスク | VERITAS のあと |
| --- | --- | --- |
| T19 | 登録簿のイベントと影響のイベントは同じ内部の HMAC 鍵で署名する | 変わっていない。明細は照合のバージョン2で番号と時点を確かめ（V3）、再送は V6 のとおり扱うが、署名の鍵は同じ |
| T21 | 二重譲渡を専用に調べる検査はない。食い違いが続くと照合のたびに指摘が増える | `DOUBLE_TRANSFER` の検査を足した（V5）。照合のバージョン2では指紋で続く食い違いの指摘を増やさない（V4）。バージョン1を使うと、これまでどおり指摘が増える |
| T23 | `expected_revision` は省略できる | 実行バージョン5では承認を `revision` に結び付け、エポックの省略を拒む（V1、V2）。既定のバージョン4では省略できるまま |
| T26 | 鍵はサーバーの起動ごとに作り、交代、失効、時刻の証明はない | 鍵の証明書、交代、失効、鍵の履歴、時刻の区別を足した（V8〜V10）。API のサーバーのパッケージの鍵は、いまも起動ごとに作り、鍵の履歴に登録しない。そのため API から取ったパッケージの `provenance` は `UNKNOWN` のまま |

## 5. 対象外

- 実在の登録簿、認定機関、タイムスタンプ局、本人確認の基盤との接続
- アンカーの秘密鍵が盗まれた場合と、2人の職員が示し合わせた場合
- ループバックの外のネットワークの攻撃者、処理の占有による妨害
- 法的な権利の確定。この市場は `LEGAL_RIGHTS_BASIS` を `NOT_ESTABLISHED` としか記録しない

## 6. 所有者の確認事項

対策を弱めずに残したことは次のとおりです。決める内容は [PROJECT_VERITAS_IMPLEMENTATION_REPORT](PROJECT_VERITAS_IMPLEMENTATION_REPORT.md) の7章に並べています。

- サンドボックスの既定を実行バージョン5にするか（V1、V2）
- 照合のバージョン1を残すか、使える場面を限るか（V3）
- アンカーを設定した市場で `REGISTER_SIGNING_KEY` を止めるか（V8）
- 失効をだれができるか、止められる側の可用性をどう守るか（V9）
- 外部のタイムスタンプがないあいだ、退役した鍵の申告の時刻をどう扱うか（V10）
- API のサーバーのパッケージの鍵に、アンカーの証明書を付ける方法（4章の T26）
- 固定する `tla2tools.jar` と、その真正性を確かめる方法（V22）
