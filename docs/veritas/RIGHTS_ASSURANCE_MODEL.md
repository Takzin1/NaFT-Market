# 権利の保証のモデル（PROJECT VERITAS の Gate B）

| 項目 | 内容 |
| --- | --- |
| 読み手 | 市場の実装を読む開発者、研究の主張を確かめる人、購入を判断する人の確認の手順を作る人 |
| 目的 | 合成のクレジットについて、研究の主張から係争の記録までの10の状態を別々に記録し、二重発行、二重計上、二重移転を別々の検査で調べ、登録簿の明細の照合で古い明細や一部だけの明細が指摘を解除しないことを示す |
| 参照するコード | `packages/rights-engine/assurance-layers.mjs`、`packages/rights-engine/claim-ledger.mjs`、`packages/rights-engine/reconciliation-v2.mjs`、`packages/market-core/rights-service.mjs`（`creditAssurance`、`claimLedgerInput`、`reconcileCreditRegistryV2`）、`packages/market-core/market-service.mjs`（実行バージョン5） |
| 検証の範囲 | `tests/unit/claim-ledger.test.mjs`、`tests/unit/reconciliation-v2.test.mjs`、`tests/integration/rights-assurance.test.mjs`、`tests/integration/fenced-execution.test.mjs`、`tests/integration/veritas-api.test.mjs`（2026-12-29 の実行結果は [TEST_REPORT](../TEST_REPORT.md)） |

扱うデータはすべて合成のもので、登録簿は市場の中の模擬の登録簿だけです。この文書の検査に合格しても、実在の登録簿の記載、認証、法的な権利のどれにもなりません。

## 1. 10の層

クレジットの記録ごとに、次の10の層の状態を別々に求めます。各層は自分の事実だけから状態を決め、ほかの層の状態を読みません。`GET /api/v1/credits/{id}/assurance` がこの10の層を返します。

| 層 | 表すこと | 表さないこと | 状態 |
| --- | --- | --- | --- |
| `RESEARCH_CLAIM` | 登録者が申告した活動、方法論のバージョン、モニタリングの期間 | 証憑、結果、権利 | `DECLARED` |
| `EVIDENCE_PACKAGE` | 保存した合成の書類と、提出のときに記録した SHA-256 | 書類の内容の確認。ハッシュの一致はバイト列が同じことだけを示す | `HASHES_MATCH`、`CHANGED_AFTER_VERIFICATION`、`HASH_MISMATCH` |
| `QUANTIFICATION_RESULT` | 現在の書類と方法論のパックから `quantify()` が出す研究上の推計値 | 取引できる数量、価格、分配金 | `NOT_QUANTIFIED`、`COMPUTED_CURRENT`、`RESULT_CHANGED`、`NOT_COMPUTABLE` |
| `VERIFICATION_ATTESTATION` | 合成の検証者の役割が、結果のハッシュを名指しして記録した内部の確認 | 認定機関による認証 | `NONE`、`ATTESTED_CURRENT`、`ATTESTATION_NOT_CURRENT` |
| `REGISTRY_RECORD` | 模擬の登録簿が確認したことと、最後の照合で合ったか | 実在の登録簿の記載、法的な権利 | `NONE`、`REQUESTED`、`CONFIRMED_RECONCILED`、`CONFIRMED_NOT_RECONCILED`、`DIFFERENCE_OPEN`、`RETIRED` |
| `LEGAL_RIGHTS_BASIS` | 削減量に対する権利の法的な根拠 | この市場が記録したり判断したりすること | `NOT_ESTABLISHED` だけ |
| `MARKET_ASSET` | 合成の資産に結びついているか、どの取引の状態か | 購入してよいかどうか。取引できる状態は、内部の保留がないことを示すだけで、購入を勧めるものではない | `NOT_LINKED`、`LISTABLE`、`SUSPENDED`、`DELISTED`、`UNLINKED` |
| `TOKEN_REPRESENTATION` | 結びついた資産のサンドボックスの単位と、登録簿の保有者のほかに単位を持つ口座の数 | 登録簿の保有者。単位を売買しても登録簿の保有者は変わらない | `NONE`、`UNITS_WITH_REGISTRY_HOLDER`、`UNITS_OUTSIDE_REGISTRY_HOLDER` |
| `RETIREMENT_RECORD` | 模擬の登録簿が償却を確認したか | 受益者の主張 | `NOT_RETIRED`、`RETIREMENT_REQUESTED`、`RETIRED_IN_REGISTRY` |
| `DISPUTE_RECORD` | 人または検査が開いた内部の係争と、その終わり方 | 裁判所の判断、権利の取り消し | `NONE`、`OPEN`、`RESOLVED`、`INVALIDATED` |

`LEGAL_RIGHTS_BASIS` の状態は `NOT_ESTABLISHED` の1つだけです。この市場は法的な権利を確定せず、外部の法的な確認の結果も記録しません。

`TOKEN_REPRESENTATION` は、ほかのテナントの口座の名前を出さず、口座の数だけを返します。登録者や保有者がこの画面を開いても、ほかの参加者の保有は分かりません。

返す値には `purchase_decision: "NOT_MADE: ..."` が入ります。どの層の状態も、どの検査の PASS も、購入、法的な適格性、認証を決めません。決めるのは人です。

## 2. 結論にしないこと

次の組では前の層の状態から後の層について何も結論しません。`NO_INFERENCE` としてコードに書き、返す値にも含めます。

| 前の層 | 後の層 | 例 |
| --- | --- | --- |
| `TOKEN_REPRESENTATION` | `REGISTRY_RECORD` | 買い手が単位を持っていても、登録簿の保有者は登録者のまま |
| `REGISTRY_RECORD` | `LEGAL_RIGHTS_BASIS` | 登録簿が発行を確認しても、法的な権利は確定しない |
| `VERIFICATION_ATTESTATION` | `LEGAL_RIGHTS_BASIS` | 内部の確認は権利の根拠にならない |
| `EVIDENCE_PACKAGE` | `VERIFICATION_ATTESTATION` | ハッシュが合っても、検証したことにはならない |
| `MARKET_ASSET` | `LEGAL_RIGHTS_BASIS` | 取引できる状態は権利を示さない |
| `QUANTIFICATION_RESULT` | `MARKET_ASSET` | 推計値は取引できる数量にならない |
| `TOKEN_REPRESENTATION` | `LEGAL_RIGHTS_BASIS` | 単位の保有は権利の保有ではない |
| `RETIREMENT_RECORD` | `TOKEN_REPRESENTATION` | 登録簿での償却は単位の扱いを決めない |

層どうしが読み合わないことは、性質のテストで確かめています。無作為な事実の組を500組作り、1つの層の事実だけを入れ替えたとき、ほかの9つの層の結果が1つも変わらないことを調べます（`tests/unit/reconciliation-v2.test.mjs`）。

## 3. 二重発行、二重計上、二重移転

`checkClaimLedger` は、登録簿の発行のまとまり（登録簿の ID、シリアルの範囲、保有者、活動、圃場、方法論とそのバージョン、モニタリングの期間、証憑のルート、有効期限）と、移転と償却のイベント（イベントの ID、登録簿の中の番号、種類、シリアルの範囲、送り手、受け手、時刻）を受け取り、3つの検査を別々に行います。1つの検査の FAIL はほかの検査の結果を変えません。

| 検査 | FAIL にするもの | UNKNOWN にするもの |
| --- | --- | --- |
| `DOUBLE_ISSUANCE` | 同じ登録簿で重なるシリアル（`SERIALS_ISSUED_TWICE`）。同じ活動、同じ方法論、重なる期間の2回の発行（`SAME_CLAIM_ISSUED_TWICE`）。登録簿や方法論のバージョンが違っても対象にする | 活動、方法論、期間のどれかが欠けている（`CLAIM_DATA_INCOMPLETE`、`PERIOD_MISSING`） |
| `DOUBLE_COUNTING` | 同じ活動か同じ圃場の重なる期間を別の方法論で発行したもの（`SAME_REDUCTION_OTHER_METHODOLOGY`）。同じ証憑のルート（`SAME_EVIDENCE_ROOT`）。同じ単位の2回の償却（`UNITS_RETIRED_TWICE`） | 活動と圃場がどちらもない、期間がない |
| `DOUBLE_TRANSFER` | 保有していない単位の移転（`TRANSFER_BY_NON_HOLDER`）。償却のあとの移転（`TRANSFER_AFTER_RETIREMENT`）。有効期限のあとの移転（`TRANSFER_AFTER_VALIDITY`）。保有者でない者の償却（`RETIREMENT_BY_NON_HOLDER`）。同じ ID で内容の違うイベント、同じ番号の2つのイベント | 番号の抜け（`REGISTRY_SEQUENCE_GAP`）。知らないシリアル（`UNITS_NOT_IN_ANY_KNOWN_BLOCK`） |

イベントは届いた順ではなく登録簿の番号の順に当て、同じ ID で同じ内容のイベントがもう一度届いたら無視して記録だけを残します。番号が抜けていたときと、登録簿が公表済みと言う番号（`registry_heads`）まで届いていないときは、抜けたところから先のイベントを当てず、その範囲を UNKNOWN のままにします。

UNKNOWN は人が確かめることを示す結果で、FAIL には変えません。知らない値を一律に拒否すると検出の件数は増えますが、登録簿の遅れのたびに正しい移転まで止まります。そのため、データで決まらないものは決まらないまま返します。

仕様で挙げた合成のケースと結果は次のとおりです（`tests/unit/claim-ledger.test.mjs`）。

| ケース | 結果 |
| --- | --- |
| 一部の移転（1〜40を移したあと、41〜100を移し、30〜50をもう一度移す） | `DOUBLE_TRANSFER` が FAIL。保有は1〜40と41〜100に分かれる |
| 登録簿の遅延（番号1と3だけが届く） | `DOUBLE_TRANSFER` が UNKNOWN。番号3は未決のイベントとして返す |
| 重複したイベント | 同じ内容なら PASS のまま記録だけを残す。違う内容なら FAIL |
| 順序の入れ替わり（2、1の順に届く） | 1、2の順に当てた結果と同じ |
| 競合する移転（同じ単位を2人に移す） | 番号の早いほうを当て、遅いほうが FAIL |
| 有効期限のあとの移転 | FAIL |
| 償却のあとの移転 | `DOUBLE_TRANSFER` が FAIL。`DOUBLE_COUNTING` は PASS のまま |

無作為な移転と償却の列（300通り）でも、保有の範囲がつねに発行の範囲を隙間なく分けること、届く順を入れ替えても結果が変わらないこと、すべてのイベントを2回送っても結果が変わらないこと、途中のイベントを1つ抜くと PASS にならないことを確かめています。保有者だけが送る列（200通り）では FAIL が出ません。

市場の記録からは `claimLedgerInput` が入力を作ります。登録簿が確認したクレジット1件を1つのまとまりとし、シリアルは発行した数量の百万分の1を1単位とする合成の番号です。同じ登録簿のまとまりには重ならない番号の範囲を順に割り当てるので、市場の記録から `SERIALS_ISSUED_TWICE` は出ません。同じ主張を2回発行したものは `SAME_CLAIM_ISSUED_TWICE` で見つけます。Gate B の実装ではどのまとまりの番号も1から始まっていたため、同じ登録簿にクレジットが2件あると、シリアルの二重発行としてつねに報告していました。この誤りは Gate F で見つけて直しました。市場の移転と償却はクレジット全体を動かすので、一部の移転は市場の記録からは生じず、合成の登録簿のデータでだけ確かめています。`GET /api/v1/credits/{id}/assurance` の `claim_checks` はそのクレジットのまとまりに関わる指摘だけを返し、取引を止めません。取引を止める判断はこれまでどおり権利の状態の条件（`detectRightsConflicts` など）が行います。

## 4. 登録簿の照合のバージョン2

`RECONCILE_CREDIT_REGISTRY_V2`（`POST /api/v2/credit-registry/reconciliations`）は、明細に次の値を求めます。

| 値 | 使い方 |
| --- | --- |
| `statement_seq` | 登録簿の明細の番号。前回の明細より大きくなければ記録だけにする |
| `as_of_ms` | 明細の時点。前回より古いか、既定で24時間（`registry_statement_max_age_ms`）より古ければ記録だけにする |
| `fetched_at_ms` | 市場が明細を受け取った時刻。明細の時点より前か、現在より後なら記録だけにする |
| `complete`、`total_entries` | 明細がすべての項目を含むか。`complete` が偽か、項目の数が `total_entries` と違えば一部だけの明細とする |

明細の扱いは3つです。

| 扱い | 条件 | できること |
| --- | --- | --- |
| `FULL` | 番号が新しく、時点が新しく、すべての項目を含む | 指摘を開く、係争にする、解除する、照合済みにする |
| `NO_CLEARING` | 番号と時点は新しいが一部だけ | 含まれる項目について指摘を開き、係争にする。解除も照合済みにもしない。項目がないことから `MISSING_IN_REGISTRY` を結論しない |
| `RECORDED_ONLY` | 番号か時点が古い。同じ番号で内容が違う | 照合の記録と通知だけを残す。指摘、係争、照合済みかどうか、前回の明細の記録は変えない |

前回とまったく同じ明細は `CREDIT_STATEMENT_ALREADY_RECONCILED`（409）で受け付けません。同じ番号で内容の違う明細は `RECORDED_ONLY` とし、重要度の高い通知を出します。番号が飛んだ明細は、すべての項目を含む明細なら `FULL` として扱い、飛んだことを記録に残します。

食い違いには指紋（登録簿、クレジット、食い違いの種類、登録簿の参照番号のハッシュ）を付けます。

| 移り方 | いつ | 指摘 |
| --- | --- | --- |
| `FIRST_DETECTED` | 初めて見つけた | 新しい指摘を開く |
| `CONTINUING` | 前回も今回もある | 新しい指摘を開かず、見た回数と最後に見た照合を更新する |
| `RESOLVED` | `FULL` の明細で見つからなかった | その指紋の指摘を解除する |
| `RECURRED` | 解除したあとにまた見つけた | 新しい回（エピソード）として新しい指摘を開く |

指紋の記録は消さず、回ごとの開いた照合と解除した照合を残します。照合の記録は `RECORDED_ONLY` のものも含めてすべて残ります。

バージョン1の `RECONCILE_CREDIT_REGISTRY` はこれまでのジャーナルを再生するために変えずに残しています。バージョン1には時点と番号の検査がなく、2日前の時点の明細でも指摘を解除できます。同じ明細をバージョン2に渡すと記録だけになります（`tests/integration/rights-assurance.test.mjs` の最後のテスト）。

## 5. 実行バージョン5

判断の照合（エポックとリビジョン）を必須にする実行バージョン5を足しました。決めたことは [ADR-0005](../adr/0005-fenced-execution-version.md)、照合する所は [TRANSACTION_FENCING](../TRANSACTION_FENCING.md) の7節にあります。

バージョン5では、2人で決める遷移の提案ごとに提案したときのリビジョンを記録し、記録が変わったあとの承認を受け付けません。バージョン4では、`INVALIDATE` の提案のあとで登録者が証憑を直しても、2人目の承認でそのまま無効にできていました（`tests/integration/fenced-execution.test.mjs`）。バージョン5ではこの承認を `CREDIT_APPROVAL_STALE`（409）で拒否し、提案した人が現在の記録で提案し直します。

## 6. 限界と所有者の確認事項

- 明細には署名がありません。明細が登録簿から来たことは、この Gate では確かめていません。署名と信頼の起点は Gate C で扱います。
- 明細の最大の古さの既定値（24時間）は仮定の値です。実在の登録簿の公表の間隔は確かめていません。
- 市場の記録から作る二重移転の検査の入力は、クレジット1件を1つのまとまりとする合成の番号です。実在の登録簿のシリアルの体系とは対応していません。
- `RESUME_MARKET`（市場全体の再開）には照合する番号がありません。市場全体の停止は1つの真偽値で、エポックもリビジョンも持たないためです。照合を足すかどうかは所有者の確認事項として残します。
- サンドボックスの API を初めからバージョン5で動かすか（`fencing: 'REQUIRED'`）は、所有者の確認事項です。既定の動作はバージョン4のままです。
