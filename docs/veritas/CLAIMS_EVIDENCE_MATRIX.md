# 主張と根拠の対応表（PROJECT VERITAS Phase I）

| 項目 | 内容 |
| --- | --- |
| 読み手 | 研究の主張を確かめる人、審査員、共同研究者 |
| 目的 | Gate A から Gate H の主張ごとに、実装の状態、ソース、コミット、テストと測定、独立した検証、確かめていないことを1行で示す |
| 参照するコード | 各行の「ソース」の列 |
| 検証の範囲 | テストの件数と結果は 2026-12-29 の実行です（[TEST_REPORT](../TEST_REPORT.md)）。測定はすべて1台の環境の合成データで、実在の登録簿、買い手、検証機関は関わっていません |

P81〜P84 の主張は [docs/CLAIMS_EVIDENCE_MATRIX.md](../CLAIMS_EVIDENCE_MATRIX.md) にあり、ここでは書き換えません。

「状態」は次の4つのどれかです。実装済み（主張どおりに実装し、テストか測定で確かめた）、一部（実装したが主張に制約が残る）、未実装、支持されず（実装して測ったが主張どおりにならなかった）。「独立した検証」は市場のコードを使わない検査か、別の言語で書いた検査のことです。

コミットは Gate A が `893256d`、B が `5b6c05c`、C が `2635867`、D が `6d979eb`、E が `b33b208`、F が `7d3f12d`、G が `33bdab3` です。Gate H のコミットはこの文書を含むコミットです。

## 1. 統合と権利（Gate A、Gate B）

| ID | 主張 | 状態 | ソース | コミット | テストと測定 | 独立した検証 | 確かめていないこと |
| --- | --- | --- | --- | --- | --- | --- | --- |
| VC01 | PR #9 の署名付きの買い手パッケージを、コードを複製せずにアダプタと契約のテストで市場につなげる | 実装済み | `adapters/agricultural-buyer/jump-package.mjs`、`fixtures/jump/` | A | `tests/integration/jump-contract.test.mjs`（6件） | PR #9 の `market-contract.mjs` をこのブランチで実行し、終了コード0 | PR #9 の検証の全部は `jump/verify.py` が要るため、アダプタは `NOT_REPLAYED` と報告する |
| VC02 | クレジットの記録の10の層を、互いの状態を読まずに別々に求める | 実装済み | `packages/rights-engine/assurance-layers.mjs` | B | `tests/unit/reconciliation-v2.test.mjs`（層どうしが読み合わないことを500組で確かめる）、`tests/integration/rights-assurance.test.mjs` | なし | `LEGAL_RIGHTS_BASIS` は `NOT_ESTABLISHED` だけで、法的な権利は扱わない |
| VC03 | 二重発行、二重計上、二重移転を別々の検査で見つけ、データで決まらないものは UNKNOWN にする | 実装済み | `packages/rights-engine/claim-ledger.mjs` | B、F（入力の番号の不具合を直した） | `tests/unit/claim-ledger.test.mjs`（8件。無作為の列300通りと200通り） | TLA+ の `MarketFollowsRegistry` と `HolderOnlyByConfirmedTransfer`（真正性を確かめていない jar） | 市場の記録から作る番号は合成のもので、実在の登録簿のシリアルの体系と対応しない。市場の検査は市場の記録だけを見る |
| VC04 | 古い明細と一部だけの明細では、指摘も取引の停止も解除しない | 一部 | `packages/rights-engine/reconciliation-v2.mjs`、`RECONCILE_CREDIT_REGISTRY_V2` | B | `tests/integration/rights-assurance.test.mjs` | TLA+ の `KnownDifferenceNeverTraded`、`IncompleteClearsNothing` | バージョン1の `RECONCILE_CREDIT_REGISTRY` は残っており、2日前の明細でも指摘を解除できる |
| VC05 | 同じ食い違いが続いても指摘を増やさず、初回、継続、解消、再発を分ける | 実装済み | 同上（指紋） | B | `tests/unit/reconciliation-v2.test.mjs` | なし | 実在の登録簿の参照番号の付け方 |
| VC06 | 古い承認とエポックの古い判断を拒む | 一部 | `packages/market-core/market-service.mjs`（実行バージョン5） | B | `tests/integration/fenced-execution.test.mjs`（5件） | TLA+ の `ApprovalOnUnchangedRecord`、`ResumeOnCurrentEpoch` | 既定はバージョン4のまま。`RESUME_MARKET` には照合する番号がない |
| VC07 | 状態を変える経路は `MarketService.execute` だけのまま | 実装済み | 足した状態の変更は `RECONCILE_CREDIT_REGISTRY_V2`、`REGISTER_CERTIFIED_SIGNING_KEY`、`ROTATE_SIGNING_KEY` のコマンドだけ。Gate B から F で足した純粋な部品（`assurance-layers.mjs`、`claim-ledger.mjs`、`reconciliation-v2.mjs`、`packages/trust-infrastructure/`、`packages/buyer-decision/`、`adaptive-reverification.mjs`）は市場の状態を直接は書かない | B、C | コマンドごとのテスト | なし | ほかの経路がないことを機械的に確かめる検査はない。コードを読んで確かめた |

## 2. 鍵と署名（Gate C）

| ID | 主張 | 状態 | ソース | コミット | テストと測定 | 独立した検証 | 確かめていないこと |
| --- | --- | --- | --- | --- | --- | --- | --- |
| VC08 | 鍵は1つの領域と1つの用途にだけ属し、別の領域の文の署名には使えない | 実装済み | `packages/trust-infrastructure/trust-domains.mjs` | C | `tests/unit/trust-infrastructure.test.mjs`（7件） | なし | 市場が署名を確かめるのは NaFT の差分イベントだけ |
| VC09 | 鍵の登録と交代には、アンカーの証明書と1回だけ使える承認の番号が要る | 一部 | `packages/market-core/trust-service.mjs` | C | `tests/integration/trust-keys.test.mjs`（6件） | TLA+ の `CertifiedOnlyWithCertificate`。限界の検査で、役割だけの `REGISTER_SIGNING_KEY` から証明書のない鍵が有効になることを確かめた | 役割だけの登録が残っている。アンカーを交代する手順がない |
| VC10 | パッケージと同じ経路で届いたアンカーでは、独立した信頼に達したと扱わない | 実装済み | `tools/trust-verifier/verify-trust.mjs` | C | `tests/integration/trust-verifier.test.mjs`（3件） | 道具とライブラリの判定が200組で一致 | 経路の名前は買い手が書く値で、本当に別の経路かは確かめられない |
| VC11 | 信頼できる外部のタイムスタンプがなければ時刻を未検証とし、模擬の局の時刻と分ける | 実装済み | 同上（`UNVERIFIED`、`SIMULATED_ONLY`、`INVALID`） | C | `tests/unit/trust-infrastructure.test.mjs` | なし | RFC 3161 のタイムスタンプは検証しない。実在の局はない |
| VC12 | 署名したチェックポイントの分岐、巻き戻し、抜け、再送を見分ける | 実装済み | `packages/trust-infrastructure/` | C | 同上（300組） | 同上 | 公開のログも、ほかの検証者と先頭を比べる仕組みもない |
| VC13 | 失効した鍵の署名を受け付けず、退役した鍵の署名は時刻の根拠を付けて返す | 一部 | 同上 | C | `tests/integration/trust-keys.test.mjs` | TLA+ の `NoAcceptanceByRevokedKey`、`NoAcceptanceAfterRetirement`。限界の検査で、退役より前の時刻を申告した署名を受け入れること、失効より前に取得した履歴では鍵が有効に見えることを確かめた | 申告の時刻を確かめる手段がない |

## 3. 買い手の検証（Gate D）

| ID | 主張 | 状態 | ソース | コミット | テストと測定 | 独立した検証 | 確かめていないこと |
| --- | --- | --- | --- | --- | --- | --- | --- |
| VC14 | 7つの観点を別々に返し、1つの PASS で購入の適格性を決めない | 実装済み | `tools/credit-verifier/verify-credit-package-v3.mjs`（`decideEligibility`） | D | `tests/unit/buyer-v3-eligibility.test.mjs`（546,875 通りで PASS は1通り） | Python の検査（`tests/oracle/buyer_v3_oracle.py`）が914件で一致 | 人が結果をどう読むか |
| VC15 | 署名者が値を変えて署名し直した変更のうち、バージョン2より多くを見つける | 実装済み | 同上 | D | `tests/integration/buyer-v3-mutation.test.mjs`（902個のうちバージョン2は781個、バージョン3は815個を検出） | 同上。受け取る10個の結果を PASS にして Python だけで検査すると、815件のうち320件を FAIL にした | 87個（正しい形の時刻では90個）は検出できない |
| VC16 | ハッシュの一致だけで原本の内容を確かめたとしない | 実装済み | 同上（`EVIDENCE_INCLUDED_COPIES_ONLY`） | D | `tests/integration/buyer-verification-v3.test.mjs` | 同上 | 原本が本当に別の経路で届いたか |
| VC17 | 償却と無効の記録は、ほかの結果によらず購入できない | 実装済み | 同上（`never_purchasable`） | D | 同上、場面 S8 | TLA+ の `RetiredIsFinal`、Python の検査 | 市場の外での移転は次の明細まで分からない |
| VC18 | 不明な値を一律に拒まない | 実装済み | 同上、`claim-ledger.mjs` | B、D | 適格性の規則（`FAIL` と `STALE` がなければ `UNKNOWN`）、明細にない項目から `MISSING_IN_REGISTRY` を結論しない | TLA+ の `UnknownIsNotFailure` | UNKNOWN による人の確認の手間 |
| VC19 | 市場のコードを読み込まずに、買い手が検証できる | 実装済み | 同上（組み込みのモジュールと、バージョン2と信頼の検証の道具だけを読み込む） | D、H | リポジトリの外に写したコマンドの検査、審査員向けのデモで11個すべての報告が市場の中の報告と一致 | Python の検査 | Python の検査は、バージョン2の10個の検査の結果を JavaScript から受け取る |

## 4. 再検証、判断材料、形式検証、納品物（Gate E から Gate H）

| ID | 主張 | 状態 | ソース | コミット | テストと測定 | 独立した検証 | 確かめていないこと |
| --- | --- | --- | --- | --- | --- | --- | --- |
| VC20 | ノードの単位の差分（C）と適応型（D）は、全件の計算し直し（A）と同じ保留と追跡を決める | 実装済み | `packages/evidence-graph/adaptive-reverification.mjs` | E | `tests/unit/adaptive-reverification.test.mjs`（6件）、2回のベンチマーク（見逃し0件、C と D の必要のない保留0件） | A を正解とする照合 | 実際の証拠と変更の分布。市場の経路にはつないでいない |
| VC21 | 差分の方法は、全件の計算し直しよりつねに速い | 支持されず | 同上 | E | 1回目の実行の変更 100% では、1,000件から 100,000件のどの大きさでも B、C、D が A より遅い。2回目の実行の 100,000件では B だけが遅い。C は 50% と方法論の移行でも A より遅い | — | — |
| VC22 | D は B よりつねに速い | 支持されず | 同上 | E | 100,000件では、1回目の実行の 50%、100%、移行と、2回目の実行の 0.1%、10%、50%、移行で B が D より速い。1,000,000件の移行でも B が速い。B は必要のない保留を出す（100,000件の 1% で 1,844件） | — | 人が確かめる手間の数え方 |
| VC23 | D の費用のモデルが処理の時間を予測する | 一部 | 同上 | E | 実際の時間と予測の比は 1.07〜2.46 で、100,000件以上では予測が実際の半分以下になる条件がある | — | 大きなヒープでの回収の時間 |
| VC24 | 判断材料は7つの問いに答え、購入の判断を出さない | 実装済み | `packages/buyer-decision/`、「買い手の判断材料」のタブ | F | `tests/integration/buyer-decision-scenarios.test.mjs`（4件）、`tests/e2e/buyer-decision-web.e2e.mjs`（7つの手順） | Python の検査がすべての場面のパッケージで一致 | 人による評価は行っていない |
| VC25 | 8つの場面と報告は、何度作っても同じになる | 実装済み | `scripts/research/buyer-decision-scenarios.mjs` | F | `npm run scenarios:buyer -- --check` | なし | 場面の鍵は公開のラベルから作り、何も守らない |
| VC26 | 権利と鍵の安全性の性質が、有限の構成で成り立つ | 一部 | `formal/tla/VeritasRights.tla`、`formal/tla/VeritasKeys.tla` | G | 真正性を確かめていない v1.7.4 の jar で、権利の28件と鍵の14件が期待どおり。変異17件と5件がすべて性質を破った | なし | 固定した jar では実行できず、形式検証の成功には数えない。有限の構成の結果で、システム全体の安全性の証明ではない |
| VC27 | 審査員向けのデモの合成データは、写したコマンドだけで同じ報告になり、作り直しても同じになる | 一部 | `scripts/demo/veritas-judge-demo.mjs`、`examples/veritas-buyer-packages/` | H | `tests/integration/veritas-judge-demo.test.mjs`。11個の報告が一致し、値を1つ変えると `--check` が失敗する | 写したコマンドを別のプロセスで実行 | `trust-bundle.json` は承認の ID が乱数のため作り直すと変わり、比べない |
| VC28 | PoC の6つの量のうち、人の要らない量を合成データで測れる | 一部 | `scripts/research/veritas-poc-metrics.mjs`、`reports/veritas/poc-synthetic-metrics.json` | H | `tests/research/veritas-notebook.test.mjs`。5つの量を測り、購入の判断に要する時間は計画だけ | なし | 人の判断の時間、手戻りの時間と費用、2人が同じ判断をするか（[CUSTOMER_POC_PROTOCOL](CUSTOMER_POC_PROTOCOL.md)） |
| VC29 | テストが Node.js 20、22、24 で成功する | 実装済み | `scripts/run-tests.mjs` | G、H | Gate G のコミットで 20.20.2 と 24.24.0 がどちらも380件のうち380件。Gate H の変更を加えたコミット前の作業ツリーで、20.20.2、22.23.5、24.24.0 のどれも383件のうち383件 | 配布元の SHASUMS256 と照合した Node.js の実行ファイル | ほかのバージョンの Node.js と、Linux のほかの環境 |
