# 形式検証の報告（Gate G）

| 項目 | 内容 |
| --- | --- |
| 対象 | PROJECT VERITAS の Gate G。`formal/tla/VeritasRights.tla`、`formal/tla/VeritasKeys.tla` と、それぞれのマニフェスト `veritas-rights-checks.json`、`veritas-keys-checks.json` |
| 結果の場所 | `formal/results/veritas/unconfirmed-jar-1.7.4/rights/`、`formal/results/veritas/unconfirmed-jar-1.7.4/keys/` |
| 関係する文書 | [監査](REPOSITORY_INTEGRATION_AUDIT.md)、[権利の保証のモデル](RIGHTS_ASSURANCE_MODEL.md)、[暗号の信頼のモデル](CRYPTOGRAPHIC_TRUST_MODEL.md)、これまでのモデルの[報告](../FORMAL_VERIFICATION_REPORT.md) |

Gate G では、クレジットの権利と登録簿の照合のモデルと、署名鍵のモデルを TLA+ で書き、TLC で有限の構成を検査しました。検査はすべて期待どおりの結果でしたが、使った TLC の jar は真正性を確かめられていません。そのため、この報告の結果は形式検証の成功として扱いません。また、PASS は検査した有限の構成のモデルについての結果で、システム全体や実装の安全性を証明するものではありません。

## 1. TLC の jar の調査

Gate A の監査で、CI の `formal` は `tla2tools.jar` の SHA-256 が固定値 `28db9aef…` と合わずに失敗していました。Gate G では、配布元のリポジトリ tlaplus/tlaplus の `.github` を読み、配布ファイルがどう作られるかを確かめました。

| 確かめたこと | 結果 |
| --- | --- |
| リリースのワークフロー | `.github/workflows/main.yml` は、master への push のたびに、リリース「The Clarke release」（v1.8.0）の `tla2tools.jar` を削除し、新しいビルドを同じ名前で上げる |
| タグ | 同じワークフローが `git tag -f v1.8.0` と `git tag -f rolling` を実行して `--force` で push する。v1.8.0 は master の HEAD `52a6ba2d`（2026-12-26）を指す。v1.7.4 はこのワークフローでは動かず、`5a47802b` を指す |
| jar とタグの対応 | jar のマニフェストの `X-Git-Revision` は、v1.8.0 が `52a6ba2d`、v1.7.4 が `5a47802b` で、どちらもタグのコミットと一致する |
| 配布元のチェックサム | リリースの変更履歴に追記されるのは SHA-1 で、jar と同じ経路から配られる。独立した経路のチェックサムは見つからなかった |
| Maven Central | ワークフローは、パッケージを取り除いて GPG で署名した別の jar を central.sonatype.com の snapshot のリポジトリに上げる。`tla2tools.jar` とはバイト列が違い、このホストにはこの環境から接続できない。`repo1.maven.org` の `org/lamport/tla2tools/` は 404 だった |
| 署名 | どちらの jar にも `META-INF` の署名ファイルがない |

不一致の原因は、固定値が「master への push のたびに置き換わる配布ファイル」を指していることです。固定した時点のビルドはもう同じ URL から取得できません。一方で、取得した jar が改ざんされていないことは確かめられませんでした。言えるのは「GitHub の公式リリースから HTTPS で取得し、マニフェストのコミットがタグと一致した」ところまでです。

この結果を受けて、次のようにしました。

- 固定値は変えていません。新しい2つのマニフェストも `checks.json` と同じ `28db9aef…` を固定しています。
- チェックサムの照合は外していません。ローカルの実行には作業用のフォルダに置いた一時的なマニフェストを使いました。このマニフェストは v1.7.4 の SHA-256 `936a2620…` を固定し、`authenticity` に `NOT_CONFIRMED` と書いたもので、`scripts/formal/run-tlc.mjs` は照合を通してから TLC を動かしています。
- CI の `formal` ジョブに2つのモデルの速い検査を足しました。固定値が合わないので、ジョブは最初の手順で止まり、失敗のままです。この失敗を成功扱いしません。
- 固定値を移すかどうかは所有者の確認事項です（12章）。

## 2. 2つのモデル

### 2.1 VeritasRights

1件の合成のクレジットの記録について、検証が済んだあとの状態、合成の登録簿の応答と照合、証拠の失効とエポック、2人の判断、市場の単位と資金、ジャーナルの再生をモデルにしました。1歩は `MarketService.execute` の1つのコマンドか、環境（登録簿、証拠の発信元）の1つの動作です。

| 構成 | 定数 |
| --- | --- |
| `base` | 利用者2（登録者と買い手または受取人）、職員2、単位2、資金は各1 |
| `three` | `base` に利用者を1人足した構成。移転の受取人を2人から選べ、単位を2人の買い手が持てる |

モデルが表さないことは、クレジットの複数の件、登録簿の複数の件、複数の通貨、検証が済むまでの状態（検証済みの記録として始める）、時刻、記録の `revision` の値（承認の前に変わったかどうかの真偽値に縮めた）、エポックの数（判断がいまのエポックのものかどうかに縮めた）です。

### 2.2 VeritasKeys

1つの鍵の領域について、アンカーの証明書による登録、役割だけの登録、ローテーション、退役、失効と、市場が受け取った署名を確かめる処理、買い手が手元の鍵の履歴でパッケージを確かめる処理をモデルにしました。鍵は登録したあとどの状態でも署名できます。盗まれた鍵が盗んだ人の手で使われ続ける場合を含めるためです。

| 構成 | 定数 |
| --- | --- |
| `shipped` | 鍵3、`REGISTER_SIGNING_KEY`（役割だけの登録）を使える。いまの実装と同じ |
| `certified-only` | `shipped` から役割だけの登録を除いた構成 |

モデルが表さないことは、複数の鍵の領域とアンカー、鍵の有効期間、実際の時刻（署名の時刻は、正しいか、退役より前と偽ったかの2通りにした）、API サーバーのパッケージの鍵です。

## 3. 検査の種類

| 種類 | 期待 | 意味 |
| --- | --- | --- |
| 安全性 | PASS | 正しいモデルで、到達できるすべての状態がすべての性質を満たす |
| 変異 | VIOLATED | 実装の検査を1つ外したモデルで、目標の性質が破れる。性質がその検査を捉えていることを示す |
| 限界 | VIOLATED | 設計が防がないことを、反例で示す。不具合として扱わない |
| 到達の確認 | VIOLATED | 性質が話題にする状態に到達できることを示す。到達できない場合の PASS でないことを確かめる |

## 4. 実行の条件

| 項目 | 値 |
| --- | --- |
| jar | TLC 1.7.4、SHA-256 `936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88`。真正性は確かめていない |
| 実行の環境 | OpenJDK 21.0.13.1、Node.js v22.23.5、Linux、4コア |
| ワーカー | 1（`nice -n 19`） |
| 同時に動いていた処理 | Gate E のベンチマーク（1スレッド）。表の時間はその影響を受けている |
| 仕様の SHA-256 | `VeritasRights.tla` は `4a3a3e12…`、`VeritasKeys.tla` は `b2835bc3…`（どちらも結果の `summary.json` に記録） |

## 5. VeritasRights の結果

28の検査がすべて期待どおりでした。

| 検査 | 期待 | 結果 | 状態の数 | 時間 |
| --- | --- | --- | --- | --- |
| `safety-base` | PASS | PASS | 187,936（深さ36） | 28.2秒 |
| `safety-three-tenants` | PASS | PASS | 810,600（深さ37） | 136.3秒 |
| `limit-outside-change` | VIOLATED | `RegistryAgreesWhileTradable` が破れる（反例7状態） | 1,075 | 1.1秒 |
| 到達の確認8件 | VIOLATED | すべて目標が破れる（反例4〜10状態） | | |
| 変異17件 | VIOLATED | すべて目標が破れる（反例2〜13状態） | | |

検査した性質は次のとおりです。

| 性質 | 内容 | 破った変異 |
| --- | --- | --- |
| `FundsConserved` | 資金の合計が変わらず、どの利用者も負にならない（台帳の釣り合い） | `NO_FUNDS_CHECK` |
| `UnitsConserved` | 資産の単位の合計が出品した数のまま変わらない（数量の保存） | `MINT_ON_TRADE` |
| `DisputedNotTradable` | 異議の中、無効、償却済みの記録の資産は取引できない | `DISPUTE_KEEPS_TRADING`、`RESUME_IGNORES_DISPUTE` |
| `TradableOnlyWhenListed` | 取引できるのは、出品中で照合が済み、未解決の所見がないときだけ | `LIST_UNRECONCILED` |
| `NoTradeOnRevokedEvidence` | 失効した証拠のまま取引を再開しない | `RESUME_ON_REVOKED` |
| `KnownDifferenceNeverTraded` | 明細で見つけた登録簿との違いが残るあいだは取引しない | `STALE_APPLIES`、`UNKNOWN_AS_MATCH` |
| `RetiredIsClosed` | 償却済みの記録には資産も単位も保留中の依頼もない | `RETIRE_WHILE_LISTED` |
| `RetiredIsFinal`、`InvalidatedIsFinal` | 償却と無効は最後の状態で、償却後に保有者も変わらない（償却後の再移転がない） | `RELIST_RETIRED` |
| `MarketFollowsRegistry` | 登録簿が外で変わらず、届いていない応答もなければ、市場の保有者と償却は登録簿と同じ（二重の移転がない） | `DUPLICATE_EVENT_APPLIED` |
| `HolderOnlyByConfirmedTransfer` | 保有者は、保留中の移転の依頼に対する登録簿の応答でだけ変わる | `DUPLICATE_EVENT_APPLIED` |
| `TwoPerson` | 2人の判断は、提案した人と別の人が承認している（職務の分離） | `SELF_APPROVAL` |
| `ApprovalOnUnchangedRecord` | 承認は、提案したときから変わっていない記録にだけ当たる | `STALE_APPROVAL` |
| `ResumeOnCurrentEpoch` | 再検証の判断は、用意したときのエポックのままのときだけ当たる（古いエポックの拒否） | `NO_EPOCH_FENCE` |
| `UnknownIsNotFailure` | 明細に含まれなかった項目を理由に記録を異議の中にしない | `UNKNOWN_AS_FAIL` |
| `IncompleteClearsNothing` | 部分の明細と古い明細は、所見も照合の未済も消さない | （変異なし。下の注を参照） |
| `ReplayMatches` | ジャーナルを最初から再生すると、いまの状態になる（再生の決定性） | `UNRECORDED_INPUT` |
| `TypeOK` | 各変数が想定した値の範囲にある | |

`IncompleteClearsNothing` を破る変異は作っていません。部分と古い明細で所見を消す誤りは、`STALE_APPLIES` と `UNKNOWN_AS_MATCH` が `KnownDifferenceNeverTraded` を破ることで捉えています。`ReplayMatches` は、状態をジャーナルを除いて識別するため（`VIEW StateView`）、各状態に最初に到達した経路についてだけ確かめています。

限界の `limit-outside-change` は、登録簿の項目が市場の外で変わったとき（別の保有者や別の数量）、市場がそれに気づくのは、その項目を含む次の明細を受け取ったときだという設計の性質を示します。気づくまでのあいだは単位が取引されることがあり、気づいたあとは `KnownDifferenceNeverTraded` のとおり資産が止まります。

## 6. VeritasKeys の結果

14の検査がすべて期待どおりでした。

| 検査 | 期待 | 結果 | 状態の数 | 時間 |
| --- | --- | --- | --- | --- |
| `safety-shipped` | PASS | PASS | 2,147,528（深さ18） | 53.3秒 |
| `safety-certified-only` | PASS | PASS | 156,344（深さ18） | 5.3秒 |
| `certified-only-every-active-key-certified` | PASS | PASS | 156,344 | 5.2秒 |
| `limit-role-only-registration` | VIOLATED | `EveryActiveKeyCertified` が破れる（反例2状態） | 3 | 0.9秒 |
| `limit-backdated-signing-time` | VIOLATED | `NoBackdatedAcceptance` が破れる（反例4状態） | 77 | 0.8秒 |
| `limit-old-key-history` | VIOLATED | `NoPassAfterRevocationOnOldHistory` が破れる（反例5状態） | 478 | 0.9秒 |
| 到達の確認3件 | VIOLATED | すべて目標が破れる | | |
| 変異5件 | VIOLATED | すべて目標が破れる（反例2〜5状態） | | |

| 性質 | 内容 | 破った変異 |
| --- | --- | --- |
| `CertifiedOnlyWithCertificate` | 鍵の履歴で証明書つきとした鍵には、アンカーの証明書がある。市場は自分で鍵を証明できない（職務の分離） | `REGISTER_WITHOUT_CERT` |
| `RotationRetiresReplaced` | ローテーションで置き換えた鍵は有効のまま残らない | `ROTATE_KEEPS_OLD` |
| `NoAcceptanceByRevokedKey` | 失効した鍵の署名を受け入れない（失効後の署名を受け入れない） | `ACCEPT_REVOKED` |
| `NoAcceptanceAfterRetirement` | 退役した鍵の署名は、申告された署名の時刻が退役より前のときだけ受け入れる | `IGNORE_RETIREMENT_TIME` |
| `RevocationIsFinal`、`RetirementIsFinal` | 失効は最後の状態で、退役した鍵が変わる先は失効だけ | `UNREVOKE` |

3つの限界は、いまの設計が防がないことです。

- `limit-role-only-registration`：`REGISTER_SIGNING_KEY` が残っているので、アンカーの証明書のない鍵が有効になります。この命令を除いた `certified-only` では、有効な鍵がすべて証明書つきになりました。
- `limit-backdated-signing-time`：署名の時刻は署名した人の申告です。退役した鍵を退役のあとで使い、退役より前の時刻を申告すると、市場はその署名を受け入れます。本当の時刻は、信頼できる外部のタイムスタンプがなければ分かりません。
- `limit-old-key-history`：買い手が失効より前に取得した鍵の履歴で確かめると、その鍵は有効に見えます。失効のあとに取得した履歴でだけ、失効が分かります。

## 7. モデルと実装の対応

モデルの PASS が実装について言えるのは、次の表の対応が正しい範囲だけです。対応そのものは TLC では確かめていないので、実装の側はテストで確かめています。

| 性質 | 実装の場所 | 実装のテスト | 実装との違い |
| --- | --- | --- | --- |
| `FundsConserved`、`UnitsConserved` | `MarketService.invariants()`（台帳の試算表、資産の供給の照合） | `tests/integration/revocation-races.test.mjs`（ランダムな順序で不変条件を確かめる）、`tests/unit/foundations.test.mjs`（`LEDGER_UNBALANCED`） | 実装は複数の資産と通貨と注文の予約を持つ。モデルは1つの資産と1つの通貨 |
| `DisputedNotTradable` | `rights-service.mjs` の `disputeCredit`（資産を止める）、`detectRightsConflicts` の `INVALID_CREDIT_TRADABLE` | `tests/integration/credit-rights.test.mjs`（不一致で取引が止まる）、`tests/unit/rights-model.test.mjs`（衝突の検出） | |
| `TradableOnlyWhenListed` | `rights-model.mjs` の `LIST` の条件（`REGISTRY_RECONCILED`、`NO_OPEN_FINDING`） | `tests/unit/rights-model.test.mjs`、`tests/integration/rights-walk.test.mjs`（シード付きのランダムな歩行） | |
| `NoTradeOnRevokedEvidence`、`ResumeOnCurrentEpoch` | `evidence-control-service.mjs`（失効でエポックを進めて資産を止める、`assertEpoch`）、`market-service.mjs` の `DECIDE_REVERIFICATION` | `tests/integration/evidence-control.test.mjs`（S01、エポックの検査）、`tests/integration/fenced-execution.test.mjs`、`tests/integration/revocation-races.test.mjs` | 実行バージョン4では `expected_epoch` を省けるので、省いた判断は `NO_EPOCH_FENCE` の変異と同じに振る舞う。省けないのは実行バージョン5（`fencing: 'REQUIRED'`）だけ |
| `KnownDifferenceNeverTraded`、`UnknownIsNotFailure`、`IncompleteClearsNothing` | `rights-service.mjs` の `RECONCILE_CREDIT_REGISTRY_V2`（明細の質が `FULL`、`PARTIAL`、`RECORDED_ONLY`） | `tests/unit/reconciliation-v2.test.mjs`、`tests/integration/rights-assurance.test.mjs` | 照合バージョン1の `RECONCILE_CREDIT_REGISTRY` はまだ使え、古い明細でも所見を閉じる。これは `STALE_APPLIES` の変異と同じで、`rights-assurance.test.mjs` の「the gap v2 closes」がこの違いを示している |
| `RetiredIsClosed`、`RetiredIsFinal`、`InvalidatedIsFinal` | `rights-model.mjs` の遷移の表（`RETIRED` と `INVALIDATED` は最後の状態。償却の依頼は保有の状態からだけ） | `tests/unit/rights-model.test.mjs`、`tests/integration/rights-walk.test.mjs`（最後の状態のあとの記録を見つける） | |
| `MarketFollowsRegistry`、`HolderOnlyByConfirmedTransfer` | `rights-model.mjs`（保有者は登録簿の遷移でだけ変わる）、`ingestCreditRegistryEvent`（`DUPLICATE_EVENT_IGNORED`） | `tests/unit/rights-model.test.mjs`、`tests/integration/credit-rights.test.mjs`（保有者は登録簿の確認でだけ動く、合わない応答は適用しない、同じ応答を2回届けても無視する） | 実装には、応答が保留中の依頼と状態に合わなければ拒否する2つ目の層がある。重複の検査を外しても、記録は `NOT_APPLIED_AGAIN` で変わらなかった |
| `TwoPerson`、`ApprovalOnUnchangedRecord` | `rights-service.mjs` の2人の判断（`CREDIT_SECOND_APPROVER_REQUIRED`、`CREDIT_APPROVAL_STALE`） | `tests/integration/credit-rights.test.mjs`、`tests/integration/fenced-execution.test.mjs`（古い承認） | 実行バージョン4（既定）では承認が提案したときの `revision` に縛られず、`STALE_APPROVAL` の変異と同じに振る舞う |
| `ReplayMatches` | `journal.mjs` とジャーナルの再生 | `tests/integration/credit-rights.test.mjs`（再生で同じクレジットになる）、`tests/integration/rights-assurance.test.mjs`、`tests/integration/snapshot-recovery.test.mjs`、`tests/integration/fenced-execution.test.mjs` | モデルは1つの記録の入力の記録漏れだけを扱う |
| `CertifiedOnlyWithCertificate` | `trust-service.mjs` の `checkKeyCertificate` と `trust-domains.mjs` の `verifyCertificate` | `tests/integration/trust-keys.test.mjs`、`tests/unit/trust-infrastructure.test.mjs` | 役割だけの `REGISTER_SIGNING_KEY` が残っている（限界の `limit-role-only-registration`） |
| `RotationRetiresReplaced` | `ROTATE_SIGNING_KEY`（新しい鍵と置き換えた鍵の退役を1つのトランザクションで行う） | `tests/integration/trust-keys.test.mjs` | |
| `NoAcceptanceByRevokedKey`、`NoAcceptanceAfterRetirement` | `signed-transport.mjs` の `verifySignature`（`EVIDENCE_SIGNATURE_KEY_REVOKED`、`EVIDENCE_SIGNATURE_AFTER_KEY_RETIRED`） | `tests/security/signed-transport.test.mjs`、`tests/integration/trust-keys.test.mjs` | 署名の時刻は申告（限界の `limit-backdated-signing-time`） |
| `RevocationIsFinal`、`RetirementIsFinal` | `changeKeyStatus`（`SIGNING_KEY_STATUS_FINAL`）、登録済みの鍵の ID の再登録の拒否（`SIGNING_KEY_ALREADY_REGISTERED`） | `tests/security/signed-transport.test.mjs`、`tests/integration/trust-keys.test.mjs` | |

この表で `DUPLICATE_EVENT_APPLIED` に当たる実装のテストがなかったので、Gate G で `credit-rights.test.mjs` に1件足しました。同じ移転の応答を2回届けると `DUPLICATE_EVENT_IGNORED` を返し、保有者、状態、履歴、版、照合済みの印が変わらないことを確かめます。同じイベントの ID で中身の違う応答は `EVENT_ID_REUSED_WITH_DIFFERENT_CONTENT` で拒否します。重複の検査を外した実装でこのテストが失敗することも確かめました。

## 8. テストの層

モデルの検査は次の層の1つです。どの層もほかの層の代わりにはなりません。

| 層 | 主な場所 | 確かめること |
| --- | --- | --- |
| 単体 | `tests/unit/` | 純粋なエンジン（権利の遷移の表、照合バージョン2、信頼の基盤、再検証の方法など） |
| 結合 | `tests/integration/` | `MarketService.execute` を通したコマンドの列、再生、API |
| 性質 | `rights-walk.test.mjs`（シード付きのランダムな歩行）、`reconciliation-v2.test.mjs`（500組）、`trust-infrastructure.test.mjs`（300シード） | 多くの入力で性質が保たれること |
| 差分 | `trust-verifier.test.mjs`（200シード）、`tests/oracle/` の Python の検査 | 別に書いた実装どうしの結果が一致すること |
| 変異 | `buyer-v3-mutation.test.mjs` | 検査を外すとテストが失敗すること |
| 安全 | `tests/security/` | 権限の境界、署名の運び方、API の入力 |
| E2E | `tests/e2e/`（Playwright と Chromium） | 画面の操作と表示 |
| 契約 | `contracts/`（ローカルの EVM だけ） | 研究用の Solidity の契約 |
| モデル検査 | `formal/tla/`（この報告） | 有限の構成の到達できるすべての状態 |

テストの数と実行の結果は [TEST_REPORT](../TEST_REPORT.md) に記録します。

## 9. 作る途中で見つけたモデルの誤り

モデルを書く途中で、次の誤りを見つけて直しました。どれもモデルの誤りで、実装の不具合ではありません。

- 記録の型の欄を文字列 `NONE` と比べていたため、TLC が「記録と文字列の比較」で止まりました。同じ形の空の記録に直しました。
- `RELIST_RETIRED` の変異は `RetiredIsClosed` を破りませんでした。モデルの `LIST` が資産を作り直すためです。目標を `RetiredIsFinal` に変えました。
- `UNRECORDED_INPUT` を「明細の種類の記録漏れ」にしたときは、反例が出ませんでした。このモデルでは、部分と古い明細は何も変えないか、完全な明細と同じ効果を持つためです。「登録簿の応答を受け入れたか拒否したかの記録漏れ」に変えました。
- 最初に書いた鍵のモデルには「有効な鍵は1つだけ」という実装にない規則が入っていました。実装は複数の有効な鍵を持てます。この規則を外し、性質をローテーションで置き換えた鍵の退役に変えました。

## 10. 再現の手順

```bash
npm run formal:rights        # VeritasRights の速い検査（27件）
npm run formal:rights:all    # 3人の利用者の構成を含む28件
npm run formal:keys          # VeritasKeys の14件
```

どれもマニフェストの固定値と jar の SHA-256 が合わなければ止まります。いまの固定値（`28db9aef…`）の jar は配布元から取得できないため、所有者が固定値を決めるまでは、この手順はそのままでは動きません。この報告の結果は、v1.7.4 を固定した一時的なマニフェストを `--manifest` で渡し、jar を `TLA2TOOLS_JAR` で渡して作りました。`--out` で結果の場所を `formal/results/veritas/unconfirmed-jar-1.7.4/` にしています。

## 11. この結果から言えないこと

- 検査した有限の構成のほかの大きさ（利用者、職員、単位、鍵の数）で性質が成り立つこと。
- 実装がモデルのとおりに動くこと。7章の対応とテストが示す範囲を超えては言えません。
- jar が配布元のビルドのとおりであること。1章のとおり、確かめていません。
- 合成のクレジットや登録簿が、実在の制度の権利や認証に当たること。モデルの「保有者」は合成の登録簿の項目で、法的な権利を表しません。

## 12. 所有者の確認事項

- TLC の固定値：v1.8.0 の URL は配布ファイルが置き換わるため、固定値として使えません。ワークフローが動かさない v1.7.4（`936a2620…`）に移すことを勧めます。ただし、タグが動かないことは jar の真正性を示しません。移す前に、別の経路で jar を確かめる方法（例えば、タグのコミットからビルドして比べる）を決める必要があります。決まるまで、CI の `formal` は失敗のままにします。
- 実行バージョン4の既定：承認を `revision` に縛る検査とエポックの検査は、実行バージョン5でだけ必ず働きます。サンドボックスの既定を5にするかどうかは、これまでの Gate から引き続く確認事項です。
- 照合バージョン1：古い明細で所見を閉じる `RECONCILE_CREDIT_REGISTRY` を残すか、使える場面を限るか。
- 役割だけの鍵の登録：アンカーを設定した市場で `REGISTER_SIGNING_KEY` を止めるかどうか（Gate C からの確認事項）。
- 署名の時刻：退役した鍵の署名を申告の時刻で受け入れる扱いを、信頼できる外部のタイムスタンプがないあいだどうするか。
