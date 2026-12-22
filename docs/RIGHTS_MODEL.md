# 権利の状態のモデル

| 項目 | 内容 |
| --- | --- |
| 読み手 | クレジットの記録の状態と遷移を確かめるエンジニア、研究者、審査員 |
| 目的 | 合成のクレジットの記録がとる12の状態、23の遷移、遷移の条件と承認、矛盾の検出、登録簿との照合を示す |
| 参照するコード | `packages/rights-engine/rights-model.mjs`、`packages/market-core/rights-service.mjs`、`adapters/credit-registry/`、`scripts/research/rights-walk.mjs` |
| 検証の範囲 | `tests/unit/rights-model.test.mjs`（5件）、`tests/integration/credit-rights.test.mjs`（8件）、`tests/integration/credit-rights-api.test.mjs`（1件）、`tests/integration/rights-walk.test.mjs`（2件）、ノートブック `notebooks/06_Rights_State_Validation.ipynb`。2026-12-22 に `feat/verifiable-carbon-infra` で実行しました |

## 1. 記録が表すもの

クレジットの記録は、合成のデータをもとに市場が内部で持つ研究用の記録です。状態は登録簿の記載でも、認証でも、法的な権利でもありません。

- 市場の単位やサンドボックスのトークンを持っても、保有者は変わりません。保有者が変わるのは、登録簿が移転を確かめたとき（`CONFIRM_TRANSFER`）だけです。
- `INVALIDATED` が無効にするのはこの内部の記録だけです。権利や登録簿の記載を取り消すものではありません。
- API の応答の `legal_rights_basis` はいつも `NOT_ESTABLISHED_BY_MARKET_UNITS_OR_TOKENS` です。
- 記録の状態を変える経路は `MarketService.execute` のコマンドだけです。遷移ごとに、ハッシュで連結した履歴の項目を1つ足します。

## 2. 状態

| 状態 | 意味 |
| --- | --- |
| `EVIDENCE_SUBMITTED` | 活動の記録と証憑の文書を提出した |
| `QUANTIFIED` | 今の証憑で算定し、`COMPUTED` の結果を記録した |
| `VERIFICATION_PENDING` | 検証を依頼した |
| `VERIFIED` | 登録者から独立した担当者（`RISK_OFFICER`）が、結果のハッシュを確かめた |
| `ISSUANCE_PENDING` | 登録簿に発行を依頼した |
| `ISSUED` | 登録簿が発行を確かめた |
| `LISTED` | 市場の資産と結び付けて出品した |
| `TRANSFER_PENDING` | 登録簿に移転を依頼した |
| `TRANSFERRED` | 登録簿が移転を確かめた |
| `RETIRED` | 登録簿が償却を確かめた。終端の状態です |
| `DISPUTED` | 人か検査が異議を開いた。結び付いた資産の取引は止まります |
| `INVALIDATED` | 2人の担当者がこの内部の記録を無効にした。終端の状態です |

`ISSUANCE_PENDING`、`ISSUED`、`LISTED`、`TRANSFER_PENDING`、`TRANSFERRED`、`RETIRED` の6つは、登録簿の記載があるか、記載を依頼している状態です（`REGISTRY_STATES`）。この6つの状態にある記録が持つ主張（活動と期間）と証憑は、使用済みとして扱います。

## 3. 遷移を起こす人

| 区分 | 誰か |
| --- | --- |
| `REGISTRANT` | 証憑を提出したテナント（役割は `SELLER`） |
| `HOLDER` | 登録簿が確かめた保有者（役割は `SELLER`）。移転の前は登録者です |
| `OPERATOR` | 遷移ごとに決めた担当者の役割。承認が2人の遷移では、提案する人と別の承認する人が要ります |
| `REGISTRY` | 設定した合成の登録簿のアダプターからの通知。API のない登録簿では、2人の担当者が登録簿の文書の SHA-256 と内容を記録します |
| `SYSTEM` | 検査が矛盾を見つけたときの市場自身。異議を開くことだけができます |

## 4. 遷移

| 遷移 | 元の状態 | 行き先 | 起こす人 | 条件 |
| --- | --- | --- | --- | --- |
| `SUBMIT` | なし | `EVIDENCE_SUBMITTED` | `REGISTRANT` | なし |
| `CORRECT_EVIDENCE` | `EVIDENCE_SUBMITTED`、`QUANTIFIED`、`VERIFICATION_PENDING` | `EVIDENCE_SUBMITTED` | `REGISTRANT` | なし |
| `AMEND_EVIDENCE` | `VERIFIED` から `TRANSFERRED` までの6つと `DISPUTED` | 同じ状態 | `REGISTRANT` | なし |
| `QUANTIFY` | `EVIDENCE_SUBMITTED` | `QUANTIFIED` | `REGISTRANT` | `EVIDENCE_INTACT`、`METHODOLOGY_EXECUTABLE`、`QUANTIFICATION_COMPUTED` |
| `REQUEST_VERIFICATION` | `QUANTIFIED` | `VERIFICATION_PENDING` | `REGISTRANT` | `EVIDENCE_INTACT`、`QUANTIFICATION_CURRENT` |
| `VERIFY` | `VERIFICATION_PENDING` | `VERIFIED` | `OPERATOR`（`RISK_OFFICER`） | `EVIDENCE_INTACT`、`QUANTIFICATION_CURRENT`、`ATTESTED_RESULT_MATCHES`、`VERIFIER_INDEPENDENT` |
| `REJECT_VERIFICATION` | `VERIFICATION_PENDING` | `EVIDENCE_SUBMITTED` | `OPERATOR`（`RISK_OFFICER`） | `VERIFIER_INDEPENDENT` |
| `REQUEST_ISSUANCE` | `VERIFIED` | `ISSUANCE_PENDING` | `REGISTRANT` | `EVIDENCE_INTACT`、`VERIFICATION_CURRENT`、`NO_DOUBLE_ISSUANCE`、`NO_DOUBLE_COUNTING`、`REGISTRY_CONFIGURED` |
| `CONFIRM_ISSUANCE` | `ISSUANCE_PENDING` | `ISSUED` | `REGISTRY` | `REGISTRY_MATCHES_REQUEST`、`REGISTRY_REFERENCE_UNIQUE`、`QUANTITY_AS_REQUESTED` |
| `REJECT_ISSUANCE` | `ISSUANCE_PENDING` | `VERIFIED` | `REGISTRY` | `REGISTRY_MATCHES_REQUEST` |
| `LIST` | `ISSUED`、`TRANSFERRED` | `LISTED` | `HOLDER` | `EVIDENCE_INTACT`、`ASSET_LINKABLE`、`REGISTRY_RECONCILED`、`NO_OPEN_FINDING`、`NO_PENDING_REGISTRY_REQUEST` |
| `UNLIST` | `LISTED` | 出品の前の状態 | `HOLDER` | `ASSET_UNWOUND` |
| `REQUEST_TRANSFER` | `ISSUED`、`TRANSFERRED` | `TRANSFER_PENDING` | `HOLDER` | `EVIDENCE_INTACT`、`TRANSFER_TARGET_VALID`、`REGISTRY_RECONCILED`、`NO_OPEN_FINDING`、`NO_PENDING_REGISTRY_REQUEST` |
| `CONFIRM_TRANSFER` | `TRANSFER_PENDING` | `TRANSFERRED` | `REGISTRY` | `REGISTRY_MATCHES_REQUEST` |
| `REJECT_TRANSFER` | `TRANSFER_PENDING` | 依頼の前の状態 | `REGISTRY` | `REGISTRY_MATCHES_REQUEST` |
| `REQUEST_RETIREMENT` | `ISSUED`、`TRANSFERRED` | 同じ状態 | `HOLDER` | `REGISTRY_RECONCILED`、`NO_OPEN_FINDING`、`NO_PENDING_REGISTRY_REQUEST` |
| `CONFIRM_RETIREMENT` | `ISSUED`、`TRANSFERRED` | `RETIRED` | `REGISTRY` | `REGISTRY_MATCHES_REQUEST` |
| `REJECT_RETIREMENT` | `ISSUED`、`TRANSFERRED` | 同じ状態 | `REGISTRY` | `REGISTRY_MATCHES_REQUEST` |
| `DISPUTE` | 終端と `DISPUTED` を除く9つの状態 | `DISPUTED` | `OPERATOR`（`RISK_OFFICER`、`MARKET_ADMIN`） | なし |
| `SYSTEM_DISPUTE` | 終端と `DISPUTED` を除く9つの状態 | `DISPUTED` | `SYSTEM` | なし |
| `REFRESH_VERIFICATION` | `DISPUTED` | 同じ状態 | `OPERATOR`（`RISK_OFFICER`） | `EVIDENCE_INTACT`、`QUANTIFICATION_COMPUTED`、`ATTESTED_RESULT_MATCHES`、`VERIFIER_INDEPENDENT` |
| `RESTORE` | `DISPUTED` | 異議の前の状態 | `OPERATOR`（`RISK_OFFICER`、`MARKET_ADMIN`）、2人 | `EVIDENCE_INTACT`、`VERIFICATION_CURRENT`、`NO_OPEN_FINDING` |
| `INVALIDATE` | `DISPUTED` | `INVALIDATED` | `OPERATOR`（`RISK_OFFICER`、`MARKET_ADMIN`）、2人 | なし |

「出品の前の状態」「依頼の前の状態」「異議の前の状態」は、記録に残した値（`listed_from`、依頼の `from_state`、`disputed_from`）から決めます。出品中の記録は出品を取り下げてからでないと移転や償却を依頼できません。

ノートブック 06 ではこの表をグラフとして調べました。`SUBMIT` から12の状態すべてに行けること、終端の状態から出る遷移がないこと、終端でない状態からはどれも終端の状態に行けることを確かめています。

## 5. 条件

市場が事実を計算し、遷移の表は条件の名前だけを持ちます。条件が1つでも満たされなければ、`CREDIT_CONDITIONS_UNMET` で断り、満たされなかった条件の名前と理由を返します。

| 条件 | 確かめること |
| --- | --- |
| `EVIDENCE_INTACT` | 保存しているどの証憑の文書も、提出のときに記録した SHA-256 のままである |
| `METHODOLOGY_EXECUTABLE` | その版の方法論が登録簿にあり、`EXECUTABLE` である |
| `QUANTIFICATION_COMPUTED` | 今の証憑で `quantify()` を実行すると `COMPUTED` になる |
| `QUANTIFICATION_CURRENT` | 今の証憑で `quantify()` を実行すると、`QUANTIFIED` のときに記録した結果のハッシュになる |
| `ATTESTED_RESULT_MATCHES` | 検証する人が確かめたとする結果のハッシュが、今の結果のハッシュと同じである |
| `VERIFIER_INDEPENDENT` | 検証する人が、登録者のテナントの人でも、提出や算定をした人でもない |
| `VERIFICATION_CURRENT` | 検証した結果のハッシュが、今の結果のハッシュと同じである |
| `NO_DOUBLE_ISSUANCE` | 同じ活動と方法論で、モニタリングの期間が重なるほかの記録が、登録簿の状態にない |
| `NO_DOUBLE_COUNTING` | 同じ証憑の文書や証憑のルートを使うほかの記録がなく、同じ活動と重なる期間をほかの方法論で主張する記録も登録簿の状態にない |
| `REGISTRY_CONFIGURED` | この市場に設定した合成の登録簿である |
| `REGISTRY_REFERENCE_UNIQUE` | ほかの記録が同じ登録簿の参照を持っていない |
| `QUANTITY_AS_REQUESTED` | 登録簿が、依頼した数量のとおりに確かめた |
| `ASSET_LINKABLE` | 市場の資産が保有者のもので、出品でき、ほかの記録と結び付いておらず、単位の数が発行した数量を超えない |
| `ASSET_UNWOUND` | 結び付いた資産に、生きている注文、終わっていない決済、保有者の外にある単位がない |
| `REGISTRY_RECONCILED` | その登録簿の最後の照合で、この記録に違いが見つからなかった |
| `NO_OPEN_FINDING` | この記録への照合の指摘で、開いているものがない |
| `NO_PENDING_REGISTRY_REQUEST` | この記録の登録簿への依頼（発行、移転、償却）で、答えを待っているものがない |
| `TRANSFER_TARGET_VALID` | 受け取るテナントがあり、保有者と違う |
| `REGISTRY_MATCHES_REQUEST` | 登録簿の通知が、待っている依頼、その登録簿、移転では依頼した受け手を指している |

発行を依頼する数量が研究の推計を超えても断りません。記録の `review_flags` に `DECLARED_ABOVE_RESEARCH_ESTIMATE` を加え、人が確かめる点として残します。推計は数量の上限として使わず、取引できる数量にも写しません。

## 6. 2人の承認

`RESTORE` と `INVALIDATE`、API のない登録簿の確認（`MANUAL_CONFIRMATION`）は、2人の担当者が要ります。

1. 1人目の呼び出しは提案として記録し、`PROPOSED` を返します。提案は遷移の名前と証憑のハッシュに結び付けます。
2. 同じ人がもう一度呼ぶと、`CREDIT_SECOND_APPROVER_REQUIRED` で断ります。
3. 別の担当者が同じ遷移と証憑で呼ぶと、遷移を実行し、2人の利用者 ID を履歴に残します。
4. 違う遷移や証憑の提案が来ると、待っている提案と入れ替えます（応答の `replaced`）。

API のない登録簿の確認では登録簿の文書の SHA-256 が要ります。市場は登録簿に何も送りません。

## 7. 異議と取引の停止

異議を開くと（`DISPUTE`、`SYSTEM_DISPUTE`）、結び付いた市場の資産を止め、重大度 `HIGH` の通知を出します。何かを元に戻すことはしません。

市場が自分で異議を開くのは次の場合です。

- 検証のあとに証憑の文書が新しい版になった（`EVIDENCE_CHANGED_AFTER_VERIFICATION`）
- 登録簿の通知が依頼と合わない、または照合で違いが見つかった（`REGISTRY_MISMATCH`）
- 照合で、市場が知っている記録の別の記載が登録簿に見つかった（`DOUBLE_ISSUANCE_SUSPECTED`）

記録を戻すには、異議につながる指摘が閉じていること（`NO_OPEN_FINDING`）と、検証した結果のハッシュが今の結果と同じであること（`VERIFICATION_CURRENT`）が要ります。証憑が変わったときは `REFRESH_VERIFICATION` で検証し直し、そのうえで2人が `RESTORE` を承認します。

記録を戻しても、止めた資産は止まったままです。資産の取引を再開するかどうかは、既存の再検証の判断（`DECIDE_REVERIFICATION`）で人が決めます。

異議の理由の値は7つあります（`DISPUTE_CODES`）。上の3つのほかの `DOUBLE_COUNTING_SUSPECTED`、`DOUBLE_TRANSFER_SUSPECTED`、`UNAUTHORIZED_CHANGE_SUSPECTED`、`REVIEW_REQUESTED` は、担当者が `DISPUTE` で選ぶ値です。市場が自動でこの4つを使うことはありません。

## 8. 二重発行、二重譲渡、二重計上

| 問題 | 防ぐ仕組み | 見つける仕組み |
| --- | --- | --- |
| 二重発行 | 発行の依頼の条件 `NO_DOUBLE_ISSUANCE`。同じ証憑の文書の ID の再提出は `CREDIT_EVIDENCE_ID_IN_USE` で断る | 不変条件の検査の `DOUBLE_ISSUANCE`。照合で見つけた別の記載（`DOUBLE_ISSUANCE_SUSPECTED`） |
| 二重計上 | 発行の依頼の条件 `NO_DOUBLE_COUNTING` | 不変条件の検査の `DOUBLE_COUNTING`（同じ文書、同じ証憑のルート、同じ活動と期間をほかの方法論で主張） |
| 登録簿の参照の重複 | 発行の確認の条件 `REGISTRY_REFERENCE_UNIQUE` | 不変条件の検査の `REGISTRY_REFERENCE_DUPLICATE`。照合の `DUPLICATE_REFERENCE` |
| 二重譲渡 | 登録簿への依頼は1件ずつ（`NO_PENDING_REGISTRY_REQUEST`）。移転の確認は依頼した受け手と一致しなければ適用しない（`REGISTRY_MATCHES_REQUEST`） | 照合の `HOLDER_MISMATCH`。通知が合わなければ指摘と異議 |
| 記録の改変 | 状態を変えるのは `execute` のコマンドだけ | 履歴のハッシュの連結を確かめる `verifyHistory`。不変条件の検査の `UNAUTHORIZED_CHANGE` と `EVIDENCE_TAMPERED` |
| 異議中の記録の取引 | 異議を開くと資産を止める | 不変条件の検査の `INVALID_CREDIT_TRADABLE` |

二重譲渡に専用の検査はありません。上の表の3つの仕組みを合わせて防いでいます。登録簿の側だけで保有者が変わった場合は、次の照合まで見つかりません。

## 9. 登録簿との照合

照合は登録簿の明細（statement）と、その登録簿の内部の記録を比べます。明細は模擬の API の登録簿では `MOCK_API`、API のない登録簿では文書の SHA-256 を付けた `MANUAL_STATEMENT` です。

| 違い | 意味 |
| --- | --- |
| `MISSING_IN_REGISTRY` | 内部では発行済みの記録が、明細にない |
| `STATUS_MISMATCH` | 状態が違う（発行済みと償却済みなど） |
| `HOLDER_MISMATCH` | 保有者が違う |
| `QUANTITY_MISMATCH` | 数量が違う |
| `CREDIT_ID_MISMATCH` | 明細の記載が別の記録を指している |
| `DUPLICATE_REFERENCE` | 明細に同じ参照が2回ある |
| `UNKNOWN_IN_REGISTRY` | 市場の知らない記載がある |
| `AWAITING_EVENT` | 登録簿が先に進んでいるが、依頼のとおりである。指摘は開くが、異議にはしない |

違いは1件ずつ指摘として記録します。登録簿の状態にある記録に違いがあれば、その記録に異議を開き、結び付いた資産を止めます。同じ記録が次の照合で一致すると、その記録の開いている指摘をすべて閉じます（`RESOLVED_BY_RECONCILIATION`）。記録の異議は閉じません。2人が `RESTORE` を承認するまで残ります。

同じ違いが続くと、照合は実行のたびに新しい指摘を開きます。ノートブック 06 の歩行（seed 2）では、登録簿の側だけの変更が続いたあいだに、開いている指摘が142件になりました。同じ違いの指摘をまとめる処理はまだありません。無効にした記録（`INVALIDATED`）は照合の対象から外すので、その記録の指摘は開いたまま残ります。償却した記録（`RETIRED`）の違いは指摘にしますが、終端の状態なので異議にはしません。

## 10. 登録簿のアダプター

市場はコマンドの中で登録簿を呼びません。コマンドは登録簿への依頼を記録するだけです。アダプターはコマンドの外で依頼に答え、その答えは HMAC で署名した内部のイベント（`INGEST_CREDIT_REGISTRY_EVENT`）として戻ります。

- アダプターは `describe`、`submit`、`statement` の3つの関数を持ちます。`describe()` が `real_registry_connected: false` を返さないアダプターは、読み込みのときに断ります。
- 設定している登録簿は `NFTM-MOCK-CREDIT-REGISTRY`（模擬の API）と `NFTM-MANUAL-REGISTRY`（API のない登録簿の代わり）の2つだけです。実在の登録簿は読みも書きもせず、ログインもしません。
- 同じイベントの ID が同じ内容で届くと `NOT_APPLIED_AGAIN` を返し、何も変えません。同じ ID で内容が違うと `EVENT_ID_REUSED_WITH_DIFFERENT_CONTENT` で断ります。
- 依頼と合わない答えは適用しません。指摘を開き、その記録に異議を開きます（`tests/integration/credit-rights.test.mjs`）。

## 11. 確かめたこと

| 確かめたこと | 方法 | 結果 |
| --- | --- | --- |
| 表が12の状態の中で閉じ、どの状態にも行ける | `tests/unit/rights-model.test.mjs` | 成功 |
| 登録簿の状態に入る遷移は登録簿の遷移だけで、保有者が変わるのもそこだけ | 同上 | 成功 |
| 履歴の項目の変更、削除、入れ替え、履歴の外で設定した状態を見つける | 同上 | 成功 |
| 提出から償却まで、保有者が登録簿の確認でだけ動く | `tests/integration/credit-rights.test.mjs` | 成功 |
| 別のテナントが買った市場の単位は権利にならない | 同上 | 成功 |
| 照合の違いで資産の取引が止まり、2人が記録を戻し、人が資産を再開するまで止まったまま | 同上 | 成功 |
| ジャーナルの再生で同じ記録、指摘、登録簿の記録を作り直す | 同上 | 成功 |
| 無作為の操作の列で7つの性質（下の表）が崩れない | `scripts/research/rights-walk.mjs`、seed 1〜10、1回 1,500 手 | 違反 0件。23の遷移すべてと12の状態すべてに到達 |

無作為の歩行で毎手のあとに確かめる性質は次の7つです。

| 性質 | 内容 |
| --- | --- |
| P1 | 市場の不変条件が成り立つ |
| P2 | どの記録も12の状態のどれかにある |
| P3 | どの履歴もハッシュの連結が正しく、遷移の表に従っている |
| P4 | 終端の状態のあとに項目がない |
| P5 | 保有者が変わるのは `CONFIRM_TRANSFER` だけ、発行した数量が変わるのは `CONFIRM_ISSUANCE` だけ |
| P6 | 同じ主張（活動と期間）が2回発行されない |
| P7 | 断った操作は、どれもコードを持つ `MarketError` である |

## 12. 限界

- 歩行は証明ではありません。到達した遷移と状態の範囲はノートブック 06 の表のとおりです。性質は遷移の表と照らして確かめるので、表そのものの誤りはこの方法では見つかりません。
- 登録簿はプロセスの中の模擬です。実際の登録簿の応答の遅れ、部分的な応答、人の手作業は模していません。
- 照合の指摘は同じ違いが続くと増え続けます（9章）。
- 無効にした記録の指摘は閉じる経路がありません。
- 二重譲渡に専用の検査はなく、登録簿の側だけの変更は次の照合まで見つかりません（8章）。
