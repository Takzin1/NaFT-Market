# PROJECT VERITAS Phase I の実装の報告

| 項目 | 内容 |
| --- | --- |
| 読み手 | PR をレビューする所有者、NaFT Core の開発者、審査員 |
| 目的 | Gate A から Gate H で変えたこと、見つけて直した不具合、実行した検査とその結果、支持された仮説と支持されなかった仮説、所有者が決めること、残るリスクを示す |
| 参照するコード | ブランチ `feat/veritas-phase1-integrated-assurance`（PR #10 の先頭 `10eab8c` から作成）。各 Gate のコミットは1章 |
| 検証の範囲 | 2026-12-29 の実行結果です。データはすべて合成で、実在のクレジット、登録簿、資金、顧客は関わっていません |

この作業は研究用のサンドボックスの中だけで行いました。実在のカーボンクレジットの発行、移転、償却、売買と、実際の資金、実在のステーブルコイン、テストネットとメインネットへの送信は行っていません。研究上の削減量を、取引の数量、価格、分配の金額に変えてもいません。`core/` と `ieee/` は `10eab8c` から変えていません。

検証の道具が返す PASS は、購入の適格性の判断、認証、登録簿上の保有、法的な権利のどれでもありません。決めるのは人です。法的な権利の根拠の層は `NOT_ESTABLISHED` だけを返します。

## 1. 基準点とコミット

| 項目 | 値 |
| --- | --- |
| 基準点 | NaFT-Market PR #10 の先頭 `10eab8c`、PR #9 の先頭 `badc252`、Natural-Fungible-Token-Market PR #6 の先頭 `1a34bfc`、NaFT Core PR #136 の先頭 `28c5edc` |
| 統合の方法 | PR #9 のコードは複製せず、アダプタと契約のテストでつないだ（[REPOSITORY_INTEGRATION_AUDIT](REPOSITORY_INTEGRATION_AUDIT.md)、[FEATURE_COMPATIBILITY_MATRIX](FEATURE_COMPATIBILITY_MATRIX.md)、[ADR-0004](../adr/0004-veritas-branch-integration.md)） |
| 状態を変える経路 | `MarketService.execute` だけのまま。足した状態の変更は `RECONCILE_CREDIT_REGISTRY_V2`、`REGISTER_CERTIFIED_SIGNING_KEY`、`ROTATE_SIGNING_KEY` のコマンドだけ |

| Gate | コミット | 内容 |
| --- | --- | --- |
| A | `893256d` | 統合の監査、PR #9 のパッケージを読むアダプタと契約のテスト |
| B | `5b6c05c` | 権利の記録の10の層、二重の主張の3つの検査、照合のバージョン2、実行バージョン5 |
| C | `2635867` | 信頼の領域、アンカーの証明書による鍵の登録と交代、鍵の履歴、署名したチェックポイント |
| D | `6d979eb` | 買い手の検証のバージョン3、市場での適格性、独立した Python の検査 |
| E | `b33b208` | 4つの再検証の方法と、それらを比べるベンチマーク |
| F | `7d3f12d` | 「買い手の判断材料」のタブ、8つの場面、3つの不具合の修正 |
| G | `33bdab3` | 権利と鍵の TLA+ のモデル、変異、限界の検査 |
| H | `a56d925` と、この文書を足したコミット | 審査員向けのデモ、PoC の量を合成データで測るスクリプト、ノートブック、文書 |

## 2. 変更前と変更後

| 項目 | 変更前（`10eab8c`） | 変更後（`a56d925`） |
| --- | --- | --- |
| `npm test` のテスト | 312件 | 383件（Gate ごとに 6、23、16、12、6、4、1、3件を足した） |
| ブラウザの E2E | 6本 | 7本（判断材料の画面の7つの手順を足した） |
| API（`docs/openapi.json`） | 141のパス、151の操作 | 150のパス、160の操作 |
| TLA+ のモデル | ContinuumMarket と DvPSettlement の2つ | VeritasRights と VeritasKeys を足して4つ |
| 2人で決める遷移の承認 | 提案のあとで記録が変わっても承認できた | 実行バージョン5では `CREDIT_APPROVAL_STALE` で拒む。既定の動作はバージョン4のまま |
| 判断のエポック | `expected_epoch` を省くと照合しなかった | 実行バージョン5では番号のない判断を 428 で拒む |
| 登録簿の照合 | 古い明細でも指摘を解除できた。食い違いが続くと照合のたびに指摘が増えた | バージョン2では古い明細と一部だけの明細を記録するだけにし、指紋で初回、継続、解消、再発を分ける。バージョン1は残している |
| 署名の鍵 | ロールを持つ人が登録できた。署名の時刻を区別しなかった | アンカーの証明書と1回だけ使える承認の番号による登録と交代、鍵の履歴、時刻の3つの状態。ロールだけの登録も残している |
| 買い手の検証 | バージョン2。署名者が値を1つ変えて署名し直した902個のうち781個を検出 | バージョン3。815個を検出し、7つの観点と市場での適格性を返す |
| 再検証の方法 | P84 の方式 D と、Phase IV の証憑の依存グラフ | 全件の計算し直し（A）、静的な依存（B）、ノードの単位の差分（C）、適応型（D）の比較。ベンチマークとテストだけが使う |
| 買い手の判断材料 | なし | 画面のタブ、API、8つの場面と11個のパッケージ |

## 3. 実装した機能

| Gate | 機能 | 主なファイル | 文書 |
| --- | --- | --- | --- |
| A | PR #9 の署名付きの農業の買い手パッケージ（`naft-agricultural-buyer/2`）を読むアダプタと、契約のテスト6件 | `adapters/agricultural-buyer/jump-package.mjs`、`fixtures/jump/` | [REPOSITORY_INTEGRATION_AUDIT](REPOSITORY_INTEGRATION_AUDIT.md) |
| B | 互いの状態を読まない10の層、二重発行と二重計上と二重移転の別々の検査、照合のバージョン2と指紋、実行バージョン5 | `assurance-layers.mjs`、`claim-ledger.mjs`、`reconciliation-v2.mjs` | [RIGHTS_ASSURANCE_MODEL](RIGHTS_ASSURANCE_MODEL.md)、[ADR-0005](../adr/0005-fenced-execution-version.md) |
| C | 5つの信頼の領域、アンカーの独立性の判定、鍵の履歴、署名の時刻の状態、チェックポイントの分岐と巻き戻しと抜けの判定、再送の扱い、独立した検証の道具 | `packages/trust-infrastructure/`、`tools/trust-verifier/` | [CRYPTOGRAPHIC_TRUST_MODEL](CRYPTOGRAPHIC_TRUST_MODEL.md) |
| D | 7つの観点（`integrity`、`reproducibility`、`provenance`、`attestation`、`registry`、`rights`、`freshness`）と市場での適格性、人の確認の要否。Python の検査 | `tools/credit-verifier/verify-credit-package-v3.mjs` | [BUYER_VERIFICATION_V3](BUYER_VERIFICATION_V3.md) |
| E | 4つの再検証の方法とベンチマーク（1,000件から 1,000,000件） | `adaptive-reverification.mjs`、`scripts/bench/veritas-reverification-bench.mjs` | [BENCHMARK_REPORT](BENCHMARK_REPORT.md) |
| F | 「買い手の判断材料」のタブ、`GET /api/v1/research/buyer-decision-scenarios`、8つの場面。判断の欄は未決のまま返し、道具は判断しない | `packages/buyer-decision/`、`scripts/research/buyer-decision-scenarios.mjs` | `reports/buyer-decision/` |
| G | 権利と鍵の TLA+ のモデル（28件と14件の検査）、性質を破る変異（17個と5個）、いまの設計が防がないことを示す限界の検査（4つ） | `formal/tla/VeritasRights.tla`、`formal/tla/VeritasKeys.tla` | [FORMAL_VERIFICATION_REPORT](FORMAL_VERIFICATION_REPORT.md) |
| H | 審査員向けのデモと再現用の合成データ、PoC の量を合成データで測るスクリプト、実行したノートブック、文書 | `scripts/demo/veritas-judge-demo.mjs`、`examples/veritas-buyer-packages/`、`scripts/research/veritas-poc-metrics.mjs`、`notebooks/07_VERITAS_Phase_I.ipynb` | 12章、[CUSTOMER_POC_PROTOCOL](CUSTOMER_POC_PROTOCOL.md) |

Gate H で書いた文書は [THREAT_MODEL](THREAT_MODEL.md)、[CLAIMS_EVIDENCE_MATRIX](CLAIMS_EVIDENCE_MATRIX.md)、[RESEARCH_NOVELTY_MATRIX](RESEARCH_NOVELTY_MATRIX.md)、[CUSTOMER_POC_PROTOCOL](CUSTOMER_POC_PROTOCOL.md)、[MITOU_ADVANCED_SPRING_2027_RESEARCH_PLAN](MITOU_ADVANCED_SPRING_2027_RESEARCH_PLAN.md) と、この報告です。

## 4. 見つけて直した不具合

| Gate | 不具合 | 直し方 |
| --- | --- | --- |
| B | 実行バージョン4では、`INVALIDATE` を提案したあとで登録者が証憑を直しても、2人目の承認でクレジットが無効になった | バージョン5で `CREDIT_APPROVAL_STALE` で拒む。バージョン4の動作は、これまでのジャーナルを再生するために残した |
| B | 照合のバージョン1は明細の時点と番号を確かめず、2日前の時点の明細でも指摘を解除できた | バージョン2ではこの明細を記録するだけにした。バージョン1は変えていない |
| B | 10の層の表示が、書いている途中でほかのテナントの口座の名前を返していた | コミットの前に、口座の数だけを返すように直した |
| B | 照合のバージョン2で初めて食い違いを見つけた直後、指摘と指紋が同じオブジェクトを指し、スナップショットを作れなかった（`SNAPSHOT_SHARED_REFERENCE`） | 指紋の記録に写しを持たせ、直す前のコードでは失敗するテストを足した |
| C | 鍵の履歴などの表示を `/admin/` の下に置いたため、既存のセキュリティのテストが失敗した | テストは変えずに、表示を `/api/v1/trust/` に移した |
| C | 届いた順が番号の順と違うチェックポイントのリストは、どの文も正しく署名されていても `INCOMPLETE` になった | 番号の順に並べ直して確かめ、注記を付けるように、道具とライブラリの両方を直した |
| D | JavaScript と Python の結果に4種類の食い違いがあった（JavaScript の辺の重複、Python の発行量0の扱い、`supersedes` の欠け、形の崩れた `as_of`） | それぞれ原因を確かめて直した |
| D | Python の検査がリポジトリの中に `__pycache__` を作っていた | `-B` を付けて実行するようにした |
| F | `claimLedgerInput` がどのまとまりのシリアルも1から始め、同じ登録簿に2件あると `SERIALS_ISSUED_TWICE` をつねに報告した | 重ならない番号の範囲を順に割り当てるように直した |
| F | バージョン3の権利の観点が `DOUBLE_TRANSFER_SUSPECTED` などの値を見ず、S5 の疑いを報告しなかった | JavaScript と Python の両方で、`_SUSPECTED` の付いた値も数えるようにした |
| F | バージョン3の完全性の観点が `monitoring_days` の辺を入力のノードに向けて探し、稲作の記録を FAIL にしていた。Python の検査も同じ誤りをしていた | JavaScript と Python の両方を直した |
| H | 審査員向けのデモの `--check` が、乱数の承認の ID を含む `trust-bundle.json` で必ず失敗した | 保存したデータに写したコマンドを実行し直して報告を比べ、`trust-bundle.json` だけをバイトの比較から外した。理由は `index.json` と README に書いた |
| H | PoC のスクリプトが、絶対パスの `--out` をリポジトリの下につないでいた | `resolve` で解決するように直した |

Gate G ではモデルの側の誤りを4つ見つけて直しました（[FORMAL_VERIFICATION_REPORT](FORMAL_VERIFICATION_REPORT.md) の9章）。実装の不具合は見つかっていません。Gate H の静的解析（ESLint の推奨の規則）では、構文の誤りと定義のない名前は0件でした。VERITAS が書いた行の指摘10件は、どれもわざと値を捨てる分割代入で、直していません。

## 5. 実行した検査と結果

Gate H のコードとデータのコミット `a56d925` を別の作業ツリーに取り出し、Linux と Node.js 22.23.5 で実行しました。Gate A から G の結果は [TEST_REPORT](../TEST_REPORT.md) にあります。

| 検査 | 結果 |
| --- | --- |
| `NFTM_REQUIRE_ORACLE=1 npm test` | 383件のうち383件が成功し、失敗とスキップは0件 |
| Node.js 20.20.2 と 24.24.0 での `NFTM_REQUIRE_ORACLE=1 npm test` | どちらも383件のうち383件が成功（配布元の SHASUMS256 と照合した実行ファイル） |
| `npm run test:e2e` | 7本（16、13、7、7、13、10、7の手順）がすべて成功 |
| `contracts/` の `npm test`（ローカルの EVM） | 28件のうち28件が成功 |
| `npm run bench:quick`、`npm run bench:reverify:quick` | どちらも正しさの検査に合格 |
| `npm run scenarios:buyer -- --check` | 作り直した JSON と日本語の報告が、コミットしたものと同じ |
| `npm run demo:veritas:check` | 写したコマンドが11個すべてで保存した報告を返した。作り直した84個のファイルが同じで、11個の `trust-bundle.json` は比べていない |
| `npm run demo`、`npm run demo:connected` | 成功 |
| `npm run openapi` のあとの `git diff --exit-code docs/openapi.json` | 差分なし |
| `npm run formal:rights`（固定した jar） | 実行の前に止まった（終了コード2）。配布元の jar の SHA-256 が固定値と合わない。照合は外していない |
| `core/` と `ieee/` | `10eab8c` から差分なし |
| 秘密鍵、ローカルのパス、認証情報の文字列の検索 | Gate H の差分（`33bdab3` から、この文書を足したコミットまで）で0件 |

競合、障害からの回復、独立した検証の検査は、既存のテストと Gate B から H で足したテストが `npm test` の中で行います。独立した検証には市場のコードを読み込まない検証の道具（`tools/credit-verifier/`、`tools/trust-verifier/`）と Python の検査（914件で食い違い0件、Gate D）を使いました。

## 6. 研究の仮説

仮説と主張の一覧は [RESEARCH_NOVELTY_MATRIX](RESEARCH_NOVELTY_MATRIX.md) と [CLAIMS_EVIDENCE_MATRIX](CLAIMS_EVIDENCE_MATRIX.md) にあります。「支持」は示した範囲の結果が仮説に反しなかったという意味で、証明ではありません。

### 6.1 支持された仮説

| 仮説 | 結果 | 範囲 |
| --- | --- | --- |
| N1：検証の結果を、パッケージだけで確かめられること、買い手の材料で確かめられること、外部の主体が要ること、確かめられないことに分けると、集めるべき材料を示せる | バージョン3は902個のうち815個を検出し、検出できない87個を分類してテストで固定した。S1 では足りない3つの材料を示した | 1種類の合成のパッケージ |
| N2：明細の扱いを3つに分け、指紋を付けると、停止を誤って解かずに、続く食い違いの指摘を増やさない | 照合のテストと、TLA+ の有限のモデルで確かめた | 模擬の登録簿の明細。実在の登録簿の実務は調べていない |
| C と D は A と同じ保留と追跡を決める（VC20） | ベンチマークの2回の実行のすべてのバッチで、B、C、D の見逃しは0件、C と D の必要のない保留も0件 | 合成のプログラム。C は 100,000件までしか動かしていない |
| 失効した鍵の署名を受け付けない（VC13 の一部） | テストと鍵のモデルで確かめた | 退役した鍵の署名は申告の時刻で受け付け、人の確認に回す |

### 6.2 支持されなかった仮説

| 仮説 | 結果 |
| --- | --- |
| N3：費用のモデルで全件と範囲の経路を選ぶと、どの変更の割合でも A より遅くならない | 1回目の実行の変更 100% では、1,000件から 100,000件で B、C、D が A より遅かった |
| 差分の方法は A よりつねに速い（VC21） | 上と同じ。2回目の 100,000件の変更 100% では B だけが A より遅かった |
| D は B よりつねに速い（VC22） | 1回目の 100,000件の 50%、100%、移行、2回目の 100,000件の 0.1%、10%、50%、移行、1,000,000件の移行（B 105,563 ms、D 123,045 ms）で B が速かった。B は必要のない保留を出す |
| D の費用のモデルが処理の時間を予測する（VC23、一部） | 予測と実際の比は 1.07 から 2.46 で、100,000件以上では予測が実際の半分以下になる条件があった |

### 6.3 確かめられなかったこと

- 顧客との PoC の仮説 H-P1 から H-P4 は実施していません（[CUSTOMER_POC_PROTOCOL](CUSTOMER_POC_PROTOCOL.md)）。
- 署名の時刻は信頼できる外部のタイムスタンプがないため、すべて未検証です。
- 権利と鍵の TLA+ の結果は、真正性を確かめていない v1.7.4 の jar（`936a2620…`）で得たもので、形式検証の成功には数えていません。結果は有限の構成でのモデル検査の結果で、システム全体の安全性の証明ではありません。

## 7. 所有者の確認事項

安全上の境界や互換性を弱めずに残し、所有者に決めてもらうことです。どれも、いまの動作は右の列のとおりです。

| # | 確認事項 | いまの扱い | 出典 |
| --- | --- | --- | --- |
| 1 | サンドボックスの既定を実行バージョン5（`fencing: 'REQUIRED'`）にするか | 既定はバージョン4。古い承認の拒否とエポックの照合は、バージョン5でだけ必ず働く | [ADR-0005](../adr/0005-fenced-execution-version.md)、[THREAT_MODEL](THREAT_MODEL.md) の V1 と V2 |
| 2 | `RESUME_MARKET` に照合する番号を足すか | 市場全体の停止は1つの真偽値で、照合する番号がない | [RIGHTS_ASSURANCE_MODEL](RIGHTS_ASSURANCE_MODEL.md) の6章 |
| 3 | 照合のバージョン1を残すか、使える場面を限るか | 古い明細で指摘を解除できるまま残している | V3 |
| 4 | アンカーを設定した市場で `REGISTER_SIGNING_KEY` を止めるか | ロールだけで鍵を登録でき、TLA+ の限界の検査でもこの鍵が有効になることを示した | V8 |
| 5 | アンカーの交代と、古いアンカーで認めた鍵の扱い | 交代の手順はない。設定のアンカーを変えると、そのアンカーで認めた鍵の行を再生できない | [CRYPTOGRAPHIC_TRUST_MODEL](CRYPTOGRAPHIC_TRUST_MODEL.md) の9章 |
| 6 | 失効をだれができるか、止められる側の可用性をどう守るか | `RISK_OFFICER` か `MARKET_ADMIN` のロールで失効でき、差分イベントの受け付けを止められる | V9 |
| 7 | 外部のタイムスタンプがないあいだ、退役した鍵の申告の時刻をどう扱うか | 退役より前と名乗る署名を受け付け、`provenance` を `UNKNOWN` にして人の確認に回す | V10 |
| 8 | API のサーバーのパッケージの鍵に、アンカーの証明書を付ける方法 | 鍵は起動のたびにメモリ上で作り、`provenance` は `UNKNOWN` のまま。アンカーの秘密鍵はサーバーに置けない | [BUYER_VERIFICATION_V3](BUYER_VERIFICATION_V3.md) の12章 |
| 9 | 古さの上限の既定（パッケージ7日、照合30日、明細7日、登録簿の明細の最大の古さ24時間） | 研究用に置いた値で、根拠はない | 同上、[RIGHTS_ASSURANCE_MODEL](RIGHTS_ASSURANCE_MODEL.md) の6章 |
| 10 | ベンチマークの変更の種類の割合（P、S、M、R、N）を、実際の分布から集めるか | 仮定の割合 | [BENCHMARK_REPORT](BENCHMARK_REPORT.md) の11章 |
| 11 | D の費用のモデルを大きさごとに測り直すか、全件の経路に移る境目を保守的にするか | 2,000件のプログラムで測った値を使う | 同上 |
| 12 | B の必要のない保留と速さのどちらを重く見るか | B は D より速い条件があるが、必要のない保留を出す | 同上 |
| 13 | 審査員向けの場面で、署名の鍵を公開のラベルから作り、原本を市場の証拠の記録から写す扱いでよいか | 報告を何度作っても同じにするための扱いで、この鍵は何も守らない | [TEST_REPORT](../TEST_REPORT.md) の Gate F |
| 14 | 審査員向けのデモの `trust-bundle.json` を、作り直しても同じにするか | 市場が乱数で作る承認の ID を含むため、作り直すと変わり、比べていない。同じにするには市場の側の変更が要る | 12章 |
| 15 | 固定する `tla2tools.jar` と、その真正性を確かめる方法 | 固定値 `28db9aef…` の jar は取得できず、CI の `formal` は失敗する。移す先の案は v1.7.4 で、移す前に別の経路で確かめる方法を決める必要がある | [FORMAL_VERIFICATION_REPORT](FORMAL_VERIFICATION_REPORT.md) の12章、V22 |
| 16 | PR #9 の系列とこのブランチを将来まとめるときの `README.md` の扱い | このブランチでは PR #10 の内容のまま | [ADR-0004](../adr/0004-veritas-branch-integration.md) |

## 8. 残るリスク

脅威ごとの対策と残るリスクは [THREAT_MODEL](THREAT_MODEL.md) の3章にあります。主なものは次のとおりです。

| リスク | 内容 |
| --- | --- |
| 市場の外での移転 | 主張の検査は市場の記録だけを見る。登録簿の外での移転には、次の明細まで気づかない |
| 時刻 | 署名の時刻はすべて未検証。退役した鍵を手に入れた人は、時刻を遡って署名できる |
| 隠された鎖 | 公開のログもほかの検証者と先頭を比べる仕組みもないため、署名者が別の鎖を隠していても分からない |
| 申告の値 | パッケージの取引の ID、数量、価格、時刻は署名者の申告のまま。チェックポイントと結び付けていない |
| 検出できない値 | バージョン3でも87個の値の変更を検出できない。`ENGINE_INTERNAL` の76個は、計算の定義を検証の道具に写さないかぎり確かめられない |
| 経路の名前 | 独立性の判定は買い手が書く経路の名前を信じる。本当に別の経路で届いたかは確かめられない |
| 既定の動作 | 既定は実行バージョン4で、照合のバージョン1とロールだけの鍵の登録も使える（7章の1、3、4） |
| 再検証の速さ | 適応型は条件によって全件の計算し直しより遅く、費用のモデルは大きな規模で外れる |
| 形式の検証 | jar の真正性を確かめていない。モデルは小さな構成で、実装との対応は人が読んで確かめた |

## 9. 実証に必要な外部の条件

| 条件 | 必要な理由 |
| --- | --- |
| 実在の登録簿の明細の形式と通知の仕組み（公開資料） | 照合のバージョン2と指紋を、模擬の登録簿の外で試すため。実在の登録簿の操作はしない |
| 信頼できるタイムスタンプ局と公開のログ | 署名の時刻とチェックポイントの先頭を、市場の外から確かめるため |
| アンカーの公開鍵を、パッケージと別の経路で配る主体 | 買い手が独立した信頼に達するため。いまはパッケージと同じ経路のアンカーを独立と扱わない |
| 顧客や協力者と、記録の扱いの同意 | PoC の段階1と段階2（[CUSTOMER_POC_PROTOCOL](CUSTOMER_POC_PROTOCOL.md)） |
| 匿名にした実際の変更の記録 | 変更の種類の割合と、再検証の費用を実際の分布で測るため |
| 法務と規制の確認 | 本番に近い条件での評価（PoC の段階3）と、それより先の検討のため |
| 真正性を確かめられる TLC の配布物 | 形式検証の結果を成功として数えるため |

## 10. NaFT Core の側で担当すべき事項（提案）

NaFT Core は変えていません。次の項目はこの作業から分かった NaFT Core の側の提案で、NaFT Core のリポジトリで判断してもらう事項です。

| 項目 | 理由 |
| --- | --- |
| ノード単位の差分イベント（`naft-node-delta-event/1`）を、`NAFT_EVIDENCE` の領域のアンカーが証明した鍵で署名すること | 市場が署名を確かめるのはこの領域の差分イベントだけ。いまの研究用の中継はメモリの中の鍵で署名し、鍵の配布と保管はこのリポジトリの範囲の外 |
| アンカーの公開鍵と信頼するピンを、証拠の束と別の経路で公開すること | デモのピンは束と同じ書き出しから来る。同じ経路のピンは独立と扱わない |
| 差分イベントに、外部のタイムスタンプを付ける場所を設けること | 発信元で時刻の根拠がないと、市場の側では時刻を未検証とするしかない |
| 変更の種類の分布を記録から出せるようにすること | ベンチマークの割合は仮定で、実際の分布がない（7章の10） |
| 書き出しのスクリプトを含む PR #136 の扱いを決めること | 市場の研究の実験は、まだマージされていない PR #136 の先頭 `28c5edc` に固定している |

## 11. 未踏の期間の開発候補

候補と確かめ方は [MITOU_ADVANCED_SPRING_2027_RESEARCH_PLAN](MITOU_ADVANCED_SPRING_2027_RESEARCH_PLAN.md) の8章にあります。外部の時刻と公開のログ、チェックポイントとパッケージの結び付け、計算の定義を独立に書くこと、費用のモデルの較正、実在の登録簿の明細の形、顧客との PoC、形式のモデルの信頼と範囲、既定の実行と古い経路の8つで、どれもまだ作っていません。

## 12. 審査員向けのデモ

データはすべて合成で、状態は人が確かめるための結果です。購入の判断、認証、登録簿上の保有、法的な権利のどれでもありません。

1. `npm run demo:veritas:check` を実行します。`examples/veritas-buyer-packages/` の11個のフォルダで、リポジトリの外に写した検証のコマンドを実行し直し、保存した報告と同じかを確かめます。続けてデータを作り直し、`trust-bundle.json` のほかのファイルが同じかを比べます。
2. 1つのフォルダを市場のコードなしで確かめるには、`tools/credit-verifier/` と `tools/trust-verifier/` を任意の場所に写し、フォルダの中で `examples/veritas-buyer-packages/README.md` のコマンドを実行します。各フォルダのコマンドは `index.json` にあります。観点が1つでも FAIL ならコマンドは終了コード1で終わり、多くのフォルダではそれが期待どおりです。
3. `npm run start:memory` で起動し、ブラウザで「買い手の判断材料」のタブを開くと、8つの場面の観点、適格性、市場の答え、人が確かめる問いを見られます。判断の欄はすべて未決です。
4. `npm run research:veritas:poc` で、PoC の量を合成データで測った結果（`reports/veritas/poc-synthetic-metrics.json`）を作り直せます。判断に要する時間は `PLANNED_NOT_MEASURED` のままです。
5. `notebooks/07_VERITAS_Phase_I.ipynb` には場面、デモの確認、PoC の量、ベンチマーク、TLC の結果を実行した出力があります。

場面の署名の鍵は公開のラベルから作るため、だれでも同じ鍵を作れます。原本は市場の証拠の記録から写したもので、経路の名前はラベルです。
