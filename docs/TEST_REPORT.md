# Test Report（P81〜P84、Carbon Exchange）

| 項目 | 内容 |
| --- | --- |
| 読み手 | 品質の根拠を確かめるエンジニア、審査員 |
| 目的 | 実行したテストと結果、テストで見つけて直した不具合、確かめていないことを示す |
| 参照するコード | `tests/`、`scripts/run-tests.mjs`、`.github/workflows/ci.yml` |
| 検証の範囲 | PROJECT VERITAS の Gate A から Gate H の節は 2026-12-29 の実行結果です。環境価値の基盤の節は 2026-12-22 の実行結果です。Carbon Exchange の Phase II の節は 2026-12-08 の実行結果です。P83、P84 の節は 2026-12-07 の実行結果です。P82 の節は 2026-12-01 の実行結果です。「結果」以降の節は P81 の時点（2026-11-30）の記録で、P81.5 では画面の文言を変えたため、E2E の期待値を更新し、全件を再実行しました |

## PROJECT VERITAS の Gate H（2026-12-29）

Gate H のコードとデータのコミット `a56d925` を別の作業ツリーに取り出し、Gate G と同じ環境（Linux、Node.js 22.23.5）で実行しました。この Gate では審査員向けのデモと再現用の合成データ、PoC の量を合成データで測るスクリプト、実行したノートブック、テスト3件を足しました。続くコミットでは文書だけを変えます。全体の結果は [PROJECT_VERITAS_IMPLEMENTATION_REPORT](veritas/PROJECT_VERITAS_IMPLEMENTATION_REPORT.md) にあります。

| 検査 | 結果 |
| --- | --- |
| `NFTM_REQUIRE_ORACLE=1 npm test` | 383件のうち383件が成功し、失敗とスキップは0件。Gate G までの380件はテストを変えずに成功し、足したテストは3件 |
| Node.js 20.20.2 と 24.24.0 での `NFTM_REQUIRE_ORACLE=1 npm test` | どちらも383件のうち383件が成功。配布元の SHASUMS256 と照合した実行ファイルを使った |
| `npm run test:e2e` | 7本（16、13、7、7、13、10、7の手順）がすべて成功 |
| `contracts/` の `npm test` | 28件のうち28件が成功 |
| `npm run bench:quick`、`npm run bench:reverify:quick` | どちらも正しさの検査に合格 |
| `npm run scenarios:buyer -- --check` | 作り直した JSON と日本語の報告が、コミットしたものと同じ |
| `npm run demo:veritas:check` | 写したコマンドが11個すべてで保存した報告を返した。作り直した84個のファイルが同じで、11個の `trust-bundle.json` は比べていない |
| `npm run demo`、`npm run demo:connected` | 成功 |
| `npm run openapi` | API の経路は変えていない。生成し直しても `docs/openapi.json` に差分はなかった |
| `npm run formal:rights`（固定した jar） | 実行の前に止まった（終了コード2）。取得した jar の SHA-256 が `660e7b33…` で、固定値の `28db9aef…` と合わない。照合は外していない |
| 静的解析（ESLint 9.39.5、`@eslint/js` の推奨の規則） | 203個のファイルで、構文の誤りと定義のない名前は0件。指摘47件（空のブロック9件、使わない変数38件）のうち、37件は VERITAS の前からある行、10件は VERITAS が書いた行で、どれもわざと値を捨てる分割代入だった。設定はコミットしていない。結果は `reports/veritas/static-analysis-eslint.json` |
| Python の6つのファイル（`tests/oracle/` の4つ、`scripts/docs/make-demo-gif.py`、`scripts/research/build-notebooks.py`） | `ast` で構文を読めた |
| `core/` と `ieee/` | PR #10 の先頭のコミット（`10eab8c`）から差分なし |
| 秘密鍵、ローカルのパス、認証情報の文字列の検索 | Gate H の差分で0件 |

足した3件のテストは次のとおりです。

| ファイル | 件数 | 確かめること |
| --- | --- | --- |
| `tests/integration/veritas-judge-demo.test.mjs` | 1 | 11個の報告の適格性と合成のラベル。どの報告も判断をせず、法的な権利を `NOT_ESTABLISHED`、時刻を `UNVERIFIED` とすること。秘密鍵とローカルのパスがないこと。`--check` が保存したデータで成功し、値を1つ変えた写しでは失敗してそのフォルダを示すこと |
| `tests/research/veritas-notebook.test.mjs` | 2 | ノートブック07が誤りなく実行され、合成のラベルと期待する出力を持ち、ローカルのパスがないこと。PoC のスクリプトを1回の実行で作り直すと、環境と機械の時間を除いてコミットした報告と同じになること。D が A より遅い行と B の必要のない保留があり、C と D には必要のない保留も見逃しもないこと |

この Gate で見つけて直したことは次のとおりです。

- 審査員向けのデモの `--check` は、市場が乱数で作る承認の ID が `trust-bundle.json` に入るため、このファイルで必ず失敗しました。保存したデータに写したコマンドを実行し直して報告を比べ、`trust-bundle.json` だけをバイトの比較から外しました。理由は `index.json` と README に書きました。
- PoC のスクリプトが絶対パスの `--out` をリポジトリの下につないでいました。`resolve` で解決するように直しました。
- ノートブック07の限界の節を書く途中で、記録のない事柄（ベンチマークの実行中に、ほかの作業が同じ機械で動いたこと）を書いていました。コミットの前に、記録のある限界（1,000,000件はどの条件も1回だけ、C は 100,000件まで）に直しました。

このブランチの CI は Draft PR を開くまで動きません（push で動くのは指定した3つのブランチだけ）。顧客や協力者との PoC、信頼できる外部のタイムスタンプ、真正性を確かめた TLC での実行は確かめていません。

## PROJECT VERITAS の Gate G（2026-12-29）

Gate G のコミットだけを別の作業ツリーに取り出し、同じ環境で実行しました。この Gate では権利と鍵の2つの TLA+ のモデル、モデルごとの検査の一覧、CI の手順を足し、市場が登録簿の応答を2回受け取る場合のテストを1件足しました。モデルと結果は [FORMAL_VERIFICATION_REPORT](veritas/FORMAL_VERIFICATION_REPORT.md) にあります。このコミットは Gate H の前の最後の状態なので、すべての検査をこのコミットで実行しました。

| 検査 | 結果 |
| --- | --- |
| `NFTM_REQUIRE_ORACLE=1 npm test` | 380件のうち380件が成功し、失敗とスキップは0件。Gate F までの379件はテストを変えずに成功し、足したテストは1件 |
| `npm run test:e2e` | 7本（16、13、7、7、13、10、7の手順）がすべて成功 |
| `contracts/` の `npm test` | 28件のうち28件が成功 |
| `npm run bench:quick`、`npm run bench:reverify:quick` | どちらも正しさの検査に合格 |
| `npm run scenarios:buyer -- --check` | 作り直した JSON と日本語の報告が、コミットしたものと同じ |
| `npm run demo`、`npm run demo:connected` | 成功 |
| `npm run openapi` | API の経路は変えていない。生成し直しても `docs/openapi.json` に差分はなかった |
| `npm run formal:rights`（固定した jar） | 実行していない。v1.8.0 の配布元がいま配る jar の SHA-256 が固定値と合わず、実行の前に拒否された（終了コード2）。照合は外していない |
| 真正性を確かめられない v1.7.4 の jar で実行した TLA+ の検査 | 権利のモデルの28件と鍵のモデルの14件が期待どおり。この Gate のコミットでは、権利の手軽な検査27件と鍵の14件をもう一度実行し、すべて期待どおりだった。形式検証の成功には数えない |
| `core/` と `ieee/` | PR #10 の先頭のコミット（`10eab8c`）から差分なし |

足したテストは `tests/integration/credit-rights.test.mjs` の1件です。移転を登録簿が確認したあと、同じ応答をもう一度受け取ると `DUPLICATE_EVENT_IGNORED` を返し、保有者、状態、履歴の長さ、`revision`、照合の済みの記録が変わらないことを確かめます。同じイベントの ID で中身の違う応答は `EVENT_ID_REUSED_WITH_DIFFERENT_CONTENT` で拒みます。このテストの確からしさを見るため、重複を無視する行を一時的に外すとテストが失敗する（`NOT_APPLIED_AGAIN` が返る）ことを確かめ、ファイルを元に戻しました。

この Gate で見つけたことは次のとおりです。

- `tla2tools.jar` の SHA-256 の不一致の原因を調べました。配布元は master への push のたびに v1.8.0 のタグを付け直し、jar を置き換えています。固定値の jar はもう配られていません。jar に署名はなく、別の経路で確かめられるチェックサムも見つかりませんでした。そのため、どの jar での結果も形式検証の成功には数えていません。
- モデルを書く途中で、モデルの側の誤りを4つ見つけて直しました（[FORMAL_VERIFICATION_REPORT](veritas/FORMAL_VERIFICATION_REPORT.md) の9章）。実装の不具合は見つかっていません。
- 限界の検査が、いまの設計が防がないことを4つ示しました。市場の外で登録簿が変わったことに次の明細まで気づかないこと、役割だけで登録した鍵が有効になること、退役した鍵の署名を申告の時刻で受け入れること、失効より前に取得した鍵の履歴では鍵が有効に見えることです。

CI の `formal` の手順は固定した jar を取り寄せるので、所有者が固定値を決め直すまで失敗します。どの結果も有限の構成でのモデル検査の結果で、システム全体の安全性の証明ではありません。Node.js 20 と 24 での実行は CI に任せ、確かめていません。

## PROJECT VERITAS の Gate F（2026-12-29）

Gate F のコミットだけを別の作業ツリーに取り出し、同じ環境で実行しました。この Gate では「買い手の判断材料」のタブ、API の経路 `GET /api/v1/research/buyer-decision-scenarios`、合成の8つの場面（S1〜S8、パッケージ11個）を足しました。場面ごとに、バージョン3の7つの観点、市場での適格性、市場が返した状態を並べ、通らなかった観点ごとに人が確かめる問いを示します。購入するかどうかは決めません。場面の報告は `reports/buyer-decision/` にあり、11個のパッケージの適格性は PASS が3個、STALE が1個、UNKNOWN が1個、FAIL が6個です。

| 検査 | 結果 |
| --- | --- |
| `NFTM_REQUIRE_ORACLE=1 npm test` | 379件のうち379件が成功し、失敗とスキップは0件。足したテストは4件。Gate E までの375件のうち、バージョン3の記録の状態のテスト1件には、稲作の記録の完全性を確かめる条件を2つ足した |
| `NFTM_REQUIRE_ORACLE=1 NFTM_V3_FULL=1` で Python の検査との比較だけを実行 | 914件（材料の組12通りと値の変更902個）で食い違いは0件 |
| `npm run test:e2e` | 7本（16、13、7、7、13、10、7の手順）がすべて成功。足した1本は買い手の判断材料の画面の7つの手順 |
| `contracts/` の `npm test` | 28件のうち28件が成功 |
| `npm run bench:quick` | 正しさの検査に合格 |
| `npm run scenarios:buyer -- --check` | 作り直した JSON と日本語の報告が、コミットしたものと同じ |
| `npm run demo`、`npm run demo:connected` | 成功 |
| `npm run openapi` | 足した経路を含めて生成し直し、コミットした `docs/openapi.json` と差分はなかった |
| TLA+ の検査 | この Gate では実行していない |

足したテストは次のとおりです。

| ファイル | 件数 | 確かめること |
| --- | --- | --- |
| `tests/integration/buyer-decision-scenarios.test.mjs` | 4 | 場面ごとの観点、適格性、市場の答え。購入の判断を出さず（判断の欄がない）、1つの PASS を判断として示さず、通らなかった観点ごとに問いがあること。2回作った報告が同じで、コミットした JSON と日本語の報告とも同じこと。Python の検査がすべての場面のパッケージでバージョン3と一致すること |
| `tests/e2e/buyer-decision-web.e2e.mjs` | 7つの手順 | ログインの前に API が8つの場面を返し、タブが開くこと。どの場面も API の値を項目ごとに表示し、判断の欄がすべて未決であること。古い承認が拒まれたこと、償却した記録が購入できないこと、足りない材料の一覧を表示すること。保存した JSON が API の応答と同じこと。390 px の画面に収まること。サーバーの市場が変わらず、ページのエラーがないこと |

この Gate で場面を作り、3つの不具合を見つけて直しました。

- 市場の記録から二重発行などの検査（`checkClaimLedger`）に渡す入力を作る `claimLedgerInput`（Gate B）は、どのまとまりのシリアルも1から始めていました。そのため同じ登録簿にクレジットが2件あると、`SERIALS_ISSUED_TWICE` をつねに報告していました。同じ登録簿のまとまりには重ならない番号の範囲を順に割り当てるように直しました。場面のテストで、2件のクレジットの主張の検査がどれも PASS になることを確かめています。
- バージョン3の権利の観点は二重の主張の疑いを `DOUBLE_TRANSFER` のような検査の名前でだけ探していました。市場が記録する指摘と紛争の値（`DOUBLE_TRANSFER_SUSPECTED` など）を見ていなかったため、S5 の疑いを報告しませんでした。JavaScript と Python の両方で、`_SUSPECTED` の付いた値も数えるように直しました。
- バージョン3の完全性の観点は、稲作の計算式が読む `monitoring_days` の辺を入力のノードに向けて探していたため、稲作の記録で `LINEAGE_FORMULA_EDGES` を FAIL にしていました。この値は監視期間から作る値で、ノードは監視期間のノードです。JavaScript と Python の両方を直しました。Python の検査も同じ誤りをしていたので、Gate D の比較では食い違いとして出ませんでした。

場面の材料には次の限界があります。

- 場面の署名の鍵は公開のラベルから作るので、だれでも同じ鍵を作れます。報告を何度作っても同じにするためで、この鍵は何も守りません。鍵は出力に書きません。
- 買い手が別の経路で集めた原本は、同じプロセスで動く市場が持つ証拠の記録から写したものです。経路の名前（`REGISTRANT_DIRECT`）はラベルで、別の経路から取り寄せたことは確かめていません。
- 市場が行う主張の検査（`claim_checks`）は市場の記録だけを見ます（`MARKET_RECORDS_ONLY`）。市場の外での移転は見えません。

実在の登録簿や検証機関から集めた材料での検査と、Node.js 20 と 24 での実行（CI に任せる）は確かめていません。顧客や買い手の反応は集めていません。

## PROJECT VERITAS の Gate E（2026-12-29）

Gate E のコミットだけを別の作業ツリーに取り出し、同じ環境で実行しました。この Gate では証拠や記録が変わったあとに確かめ直す項目を決める4つの方法（全件の計算し直し、静的な依存、ノードの単位の差分、適応型）と、それらを比べるベンチマークを足しました。4つの方法はベンチマークとテストだけが使い、`MarketService.execute` の経路にはつないでいません。内容と時間は [BENCHMARK_REPORT](veritas/BENCHMARK_REPORT.md) にあります。

| 検査 | 結果 |
| --- | --- |
| `NFTM_REQUIRE_ORACLE=1 npm test` | 375件のうち375件が成功し、失敗とスキップは0件。Gate D までの369件はテストを変えずに成功し、足したテストは6件 |
| `npm run test:e2e` | 6本（16、13、7、7、13、10の手順）がすべて成功 |
| `contracts/` の `npm test` | 28件のうち28件が成功 |
| `npm run bench:quick` | 正しさの検査に合格 |
| `npm run bench:reverify:quick` | 1,000件のすべてのバッチで正しさの検査に合格 |
| ベンチマークの2回の実行 | 1回目（`npm run bench:reverify`）と2回目（C を除いた 100,000件と 1,000,000件）は、どちらも終了コード0で正しさの検査に合格。B、C、D の見逃しは0件で、C と D の誤った保留も0件。2回の実行はコミットの前の作業ツリーで行い、方法とベンチマークのコードは実行の前から変えていない |
| `npm run demo`、`npm run demo:connected` | 成功 |
| `npm run openapi` | API の経路は変えていない。生成し直しても `docs/openapi.json` に差分はなかった |
| TLA+ の検査 | この Gate では実行していない |

足した6件のテストは `tests/unit/adaptive-reverification.test.mjs` にあり、次のことを確かめます。

| テスト | 確かめること |
| --- | --- |
| 項目の単位の状態 | 失効、食い違い、訂正のあとも、すべての項目の状態が依存グラフの状態と一致すること |
| 決定の規則 | 数量、状態、範囲、完全性が変わると保留になり、結果のハッシュだけが変わると追跡になること |
| 無作為のバッチ | 60個の無作為のバッチと方法論の移行で、C と D が A と同じ決定をし、B が見逃さず、すべての状態が A と一致すること |
| D の経路 | 費用のモデルが経路を選び、全件の経路と範囲の経路がどの順に処理しても同じ決定になること |
| C の分割 | C が大きなバッチを項目の間でだけ分け、安全に分けられないときは拒むこと |
| 拒む変更 | 依存グラフが拒む変更（知らない種類、二度めの失効、形の崩れた更新）を、どの方法も拒むこと |

この Gate で見つけたことは次のとおりです。

- D の費用のモデルは 2,000件のプログラムで測った値を使います。100,000件以上では、予測した時間が実際に処理にかかった時間の半分以下になる条件がありました。モデルは変えず、所有者の確認事項として残しています（[BENCHMARK_REPORT](veritas/BENCHMARK_REPORT.md) の11章）。
- B が D より速い条件がありました（100,000件の混合 0.1%、10%、50% と移行など）。B は誤った保留を出すので、どちらがよいかは人が確かめる手間の数え方で変わります。

実際の証拠、記録、変更の分布での時間、ネットワーク、HTTP、`MarketService` のジャーナルを含む時間、Node.js 20 と 24 での実行（CI に任せる）は確かめていません。

## PROJECT VERITAS の Gate D（2026-12-29）

Gate C のコミット `2635867` に Gate D の変更を加えた作業ツリーで、同じ環境を使って実行しました。この Gate では買い手の検証ツールのバージョン3（7つの観点と市場での適格性）、独立した Python の検査、適格性の規則をすべての組で確かめるテスト、署名者が変えても検出できない値の分類を足しました。内容は [BUYER_VERIFICATION_V3](veritas/BUYER_VERIFICATION_V3.md) にあります。

| 検査 | 結果 |
| --- | --- |
| `NFTM_REQUIRE_ORACLE=1 npm test` | 369件のうち369件が成功し、失敗とスキップは0件。Gate C までの357件はテストを変えずに成功し、足したテストは12件 |
| `NFTM_REQUIRE_ORACLE=1 NFTM_V3_FULL=1` で Python の検査との比較だけを実行 | 914件（材料の組12通りと値の変更902個）で食い違いは0件 |
| `npm run test:e2e` | 6本（16、13、7、7、13、10の手順）がすべて成功 |
| `contracts/` の `npm test` | 28件のうち28件が成功 |
| `npm run bench:quick` | 正しさの検査に合格 |
| `npm run demo`、`npm run demo:connected` | 成功 |
| `npm run openapi` | API の経路は変えていない。生成し直しても `docs/openapi.json` に差分はなかった |
| TLA+ の検査 | この Gate では実行していない。Gate A で記録した `tla2tools.jar` の SHA-256 の不一致は解消していない |

足した12件のテストは次のとおりです。

| ファイル | 件数 | 確かめること |
| --- | --- | --- |
| `tests/unit/buyer-v3-eligibility.test.mjs` | 2 | 7つの観点の値と7つの記録の状態の 546,875 通りのすべてで適格性の規則を確かめ、PASS になるのが1通りだけであること。1つの観点を悪くしても適格性が良くならないこと |
| `tests/integration/buyer-verification-v3.test.mjs` | 9 | 材料がそろったときの PASS とバージョン2の報告との一致、バージョン2の鍵の一覧だけのとき、材料を1つずつ除いたとき、食い違い、鍵の交代と失効、記録の状態、材料を減らした200通り、Python の検査との一致（既定では153件）、コマンドの終了コードとリポジトリの外の写し |
| `tests/integration/buyer-v3-mutation.test.mjs` | 1 | 902個の値を1つずつ変えて署名し直し、バージョン2で検出できない121個の4つの分類と、バージョン3で検出できない87個（正しい形の時刻に変えたときは90個）を確かめる |

この Gate で見つけたことは次のとおりです。

- JavaScript と Python の結果を比べて4種類の食い違いが見つかり、それぞれ原因を確かめて直しました。JavaScript の側では、計算のノードの辺の検査が辺の重複を見ていなかったため、辺の数も比べるようにしました。Python の側では、発行量が0の記録を拒んでいた点（バージョン2は受け付けます）、`supersedes` の欠けた方法論のバージョンを問題にしていなかった点、形の崩れた `as_of` を比べる前に型を確かめていなかった点を直しました。
- Python の検査は `quantification_oracle.py` を読み込むため、リポジトリの中に `__pycache__` を作っていました。`-B` を付けて実行し、作らないようにしました。

実在の登録簿が出す明細での検査（試したのは模擬の登録簿だけ）、信頼できる外部のタイムスタンプ（環境にない）、Node.js 20 と 24 での実行（CI に任せる）は確かめていません。

## PROJECT VERITAS の Gate C（2026-12-29）

Gate B のコミット `5b6c05c` に Gate C の変更を加えた作業ツリーで、同じ環境を使って実行しました。この Gate では信頼の領域、アンカーが署名した証明書による鍵の登録と交代、鍵の履歴、署名の時刻と受け取った時刻の区別、署名したチェックポイント、再送の扱い、独立した検証の道具を足しました。内容は [CRYPTOGRAPHIC_TRUST_MODEL](veritas/CRYPTOGRAPHIC_TRUST_MODEL.md) にあります。

| 検査 | 結果 |
| --- | --- |
| `NFTM_REQUIRE_ORACLE=1 npm test` | 357件のうち357件が成功し、失敗とスキップは0件。Gate B までの341件はテストを変えずに成功し、足したテストは16件 |
| `npm run test:e2e` | 6本（16、13、7、7、13、10の手順）がすべて成功 |
| `contracts/` の `npm test` | 28件のうち28件が成功 |
| `npm run bench:quick` | 正しさの検査に合格 |
| `npm run demo`、`npm run demo:connected` | 成功 |
| `npm run openapi` | 足した5つの経路（鍵の登録と交代のコマンド2つ、`/api/v1/trust/` の表示3つ）を含めて生成し直した。続けて2回生成し、同じハッシュになった |
| TLA+ の検査 | この Gate では実行していない。Gate A で記録した `tla2tools.jar` の SHA-256 の不一致は解消していない |

足した16件のテストは次のとおりです。

| ファイル | 件数 | 確かめること |
| --- | --- | --- |
| `tests/unit/trust-infrastructure.test.mjs` | 7 | 領域と用途の対応、アンカーの独立性、証明書の拒否の理由、鍵の履歴の書き換えと巻き戻し、署名を受け付ける規則、時刻の状態、チェックポイントの変更の見分け（300組）、再送の判定 |
| `tests/integration/trust-keys.test.mjs` | 6 | 証明書による登録と交代、承認の番号の再利用の拒否、鍵の履歴、同じアンカーでの再生とアンカーが違うときの起動の拒否、チェックポイントの文、HTTP の経路とロール |
| `tests/integration/trust-verifier.test.mjs` | 3 | 検証の道具での市場の束の検査、同じ経路で取ったアンカーを独立と扱わないこと、道具とライブラリの判定の一致（200組）、報告に全体の合否がないこと |

この Gate で見つけたことは次のとおりです。

- 既存のセキュリティのテストは `/admin/` の下の経路を `MARKET_ADMIN` と `RISK_OFFICER` だけに限っています。`AUDITOR` も読む鍵の履歴などの表示を最初は `/admin/` の下に置いたため、このテストが失敗しました。テストは変えずに、表示を `/api/v1/trust/` に移しました。
- 道具とライブラリの判定を比べるテストの結果の分布を調べたところ、届いた順が番号の順と違うリストは、どの文も正しく署名されていても `INCOMPLETE` になっていました。Gate B の照合と同じく番号の順に並べ直して確かめ、注記を付けるように、道具とライブラリの両方を直しました。
- 鍵の履歴を鍵の記録から作るとき、退役のあとで失効させると退役の理由が書き換わり、以前に固定した履歴の先頭が合わなくなります。コードを書く途中でこれに気づき、あとから変わる値は項目に入れないようにし、退役のあとで失効させても固定した先頭が有効なままであることをテストで確かめています。

実在のタイムスタンプ局での時刻の確認（環境にない）、公開のログやほかの検証者との先頭の比較（仕組みがない）、Node.js 20 と 24 での実行（CI に任せる）は確かめていません。

## PROJECT VERITAS の Gate B（2026-12-29）

Gate A のコミット `893256d` に Gate B の変更を加えた作業ツリーで、Gate A と同じ環境（Linux、Node.js 22.23.5、Python 3.13.18、Chromium）を使って実行しました。この Gate ではクレジットの10の層、二重発行と二重計上と二重移転の検査、登録簿の照合のバージョン2、実行バージョン5を足しました。内容は [RIGHTS_ASSURANCE_MODEL](veritas/RIGHTS_ASSURANCE_MODEL.md) と [ADR-0005](adr/0005-fenced-execution-version.md) にあります。

| 検査 | 結果 |
| --- | --- |
| `NFTM_REQUIRE_ORACLE=1 npm test` | 341件のうち341件が成功し、失敗とスキップは0件。Gate A の318件はテストを変えずに成功し、足したテストは23件 |
| `npm run test:e2e` | 6本（16、13、7、7、13、10の手順）がすべて成功 |
| `contracts/` の `npm test` | 28件のうち28件が成功 |
| `npm run bench:quick` | 正しさの検査に合格 |
| `npm run demo`、`npm run demo:connected` | 成功 |
| `npm run openapi` | 足した3つの経路（`GET /api/v1/credits/{id}/assurance`、`POST /api/v2/credit-registry/reconciliations`、`GET /api/v2/credit-registry/finding-fingerprints`）を含めて生成し直した。続けて2回生成し、同じハッシュになった |
| TLA+ の検査 | この Gate では実行していない。Gate A で記録した `tla2tools.jar` の SHA-256 の不一致は解消していない |

足した23件のテストは次のとおりです。

| ファイル | 件数 | 確かめること |
| --- | --- | --- |
| `tests/unit/claim-ledger.test.mjs` | 8 | 3つの検査が結果を分け合わないこと、二重発行、二重計上、二重移転、登録簿の遅延と重複と順序の入れ替わり、不正な入力の拒否、無作為の移転の列での性質（2件） |
| `tests/unit/reconciliation-v2.test.mjs` | 4 | 明細の扱いの決まり、指紋の移り方、10の層と法的な根拠の状態、層どうしが読み合わないこと（500組） |
| `tests/integration/rights-assurance.test.mjs` | 5 | 市場の中の10の層と単位の保有、照合のバージョン2の流れ、登録簿にない項目と余分な項目、再生の結果とバージョン1の結果が変わらないこと、バージョン1が古い明細で指摘を解除すること |
| `tests/integration/fenced-execution.test.mjs` | 5 | 省略できる番号の一覧とスキーマの一致、番号のない判断の拒否（428）、古い提案の承認、再開と解除のエポック、バージョン4に戻らないこと |
| `tests/integration/veritas-api.test.mjs` | 1 | HTTP での10の層、照合のバージョン2、指紋、ロールと入力の検査 |

この Gate で見つけて直したことは次のとおりです。

- 実行バージョン4では、2人で決める遷移の提案のあとで記録が変わっても、2人目が承認できました。`INVALIDATE` を提案したあとで登録者が証憑を直しても、クレジットが無効になりました。バージョン5では `CREDIT_APPROVAL_STALE` で拒否します。バージョン4の動作はこれまでのジャーナルを再生するために残しています。
- 照合のバージョン1には明細の時点と番号の検査がなく、2日前の時点の明細でも指摘を解除できました。バージョン2ではこの明細を記録するだけにします。バージョン1は変えずに残しています。
- 10の層を返す表示は、書いている途中ではほかのテナントの口座の名前を返していました。コミットの前に口座の数だけを返すように直しました。
- 照合のバージョン2で初めて食い違いを見つけた直後は、指摘と指紋の記録が同じ `detail` のオブジェクトを指していました。スナップショットは共有された参照を拒否するため（`SNAPSHOT_SHARED_REFERENCE`）、この状態ではスナップショットを作れませんでした。指紋の記録に写しを持たせ、初めて見つけた直後にスナップショットを作って戻すテストを足しました。このテストは直す前のコードでは失敗します。

明細の署名と登録簿からの出どころ（Gate C で扱う）、Node.js 20 と 24 での実行（CI に任せる）、実在の登録簿との接続（行わない）は確かめていません。

## PROJECT VERITAS の Gate A（2026-12-29）

`feat/veritas-phase1-integrated-assurance`（PR #10 の先頭 `10eab8c` から作成）で、Linux、Node.js 22.23.5、Python 3.13.18、OpenJDK 21.0.13.1、Chromium を使って実行しました。この Gate では PR #9 の署名付きの買い手パッケージを読むアダプタと契約のテストを足し、既存のコードは変えていません。統合の前と後の比べ方と PR #9 の系列の結果は [ベースラインのテストの記録](veritas/BASELINE_TEST_REPORT.md) にあります。

| 検査 | 結果 |
| --- | --- |
| `NFTM_REQUIRE_ORACLE=1 npm test` | 318件のうち318件が成功し、失敗とスキップは0件。統合の前は312件のうち312件が成功していた。足したテストは `tests/integration/jump-contract.test.mjs` の6件 |
| `npm run test:e2e` | 6本（16、13、7、7、13、10の手順）がすべて成功 |
| `contracts/` の `npm test` | 28件のうち28件が成功 |
| `npm run bench:quick` | 正しさの検査に合格 |
| `npm run demo`、`npm run demo:connected` | 成功 |
| `npm run openapi` のあとの `git diff --exit-code docs/openapi.json` | 差分なし |
| `node scripts/formal/run-tlc.mjs --tier quick --download`（CI と同じ TLA+ の速い検査） | 失敗（終了コード2）。取得した `tla2tools.jar` の SHA-256 が `660e7b33…` で、固定値の `28db9aef…` と合わない。v1.8.0 の配布ファイルが同じ URL のまま置き換わったため。固定値を変えずに作業用のマニフェストで実行した結果は [ベースラインのテストの記録](veritas/BASELINE_TEST_REPORT.md) にあり、成功の代わりにはしない |

足した6件のテストは、PR #9 がコミットしたパッケージの点検、PR #9 の `market-contract.mjs` が前提にする市場の振る舞い、署名を作り直さない改ざん、署名を作り直した偽造（原本の CSV との食い違いで見つかる場合と、別の経路のピンでしか見つからない場合）、適格や認証を名乗るパッケージ、知らない演算子と読めない原本を確かめます。

## 環境価値の基盤（Phase IV、2026-12-22）

`feat/verifiable-carbon-infra` のコミット `7b216ab` で、Linux（4コア）、Node.js 22.23.5、Python 3.13.18、Playwright 1.63.0 と Chromium を使って実行しました。Node.js 20 と 24 での確認は CI に任せています。

| 検査 | 結果 |
| --- | --- |
| `NFTM_REQUIRE_ORACLE=1 npm test` | 312件のうち312件が成功し、失敗とスキップは0件。この作業を始める前は251件のうち251件が成功していた（[PHASE_IV_CARBON_AUDIT](PHASE_IV_CARBON_AUDIT.md)）。足したテストは61件 |
| `npm run test:e2e` | 既存の5つ（16、13、7、7、13の手順）がすべて成功。足した環境価値の画面の E2E（`tests/e2e/carbon-web.e2e.mjs`）は10の手順がすべて成功 |
| `contracts/` の `npm test` | 28件のうち28件が成功。足した `credit-token.test.mjs` は8件 |
| `npm run bench:quick`、`bench:p82:quick`、`bench:carbon:quick`、`bench:market:quick` | どれも正しさの検査に合格 |
| `npm run demo`、`npm run demo:connected` | 成功 |
| `npm run openapi` のあとの `git diff --exit-code docs/openapi.json` | 差分なし |

足したテストは次の61件です。

| ファイル | 件数 | 確かめること |
| --- | --- | --- |
| `tests/unit/quantification.test.mjs` | 9 | 方法論のパックの読み込みと拒否、手計算との一致、浮動小数点を使わないこと、状態と検査の順、版の違い、有理数の計算、Merkle 木、Python の独立した実装との一致 |
| `tests/unit/valuation.test.mjs` | 5 | 観測した市場価格がないときの見出しの欠損、手計算との一致と丸め、出典のない観測の拒否、正確さ、証憑の品質の指標 |
| `tests/unit/carbon-dag.test.mjs` | 6 | 結果の節と算定の一致、証憑の変更、失効と訂正、方法論の移行、不正な入力の拒否、無作為の変更の列でも差分の状態が作り直しと一致すること |
| `tests/unit/rights-model.test.mjs` | 5 | 遷移の表が12の状態で閉じていること、登録簿の状態への入り方、条件、履歴のハッシュ連鎖、矛盾の検出 |
| `tests/unit/market-simulation.test.mjs` | 7 | 再現性、品質の効果が仮定の決まりだけから出ること、シミュレーションの価格が市場価格にならないこと、費用、設定の拒否、性質のテスト、市場の状態を読まないこと |
| `tests/integration/credit-rights.test.mjs` | 8 | 証憑から償却までの流れ、市場の単位と権利の区別、照合の食い違いによる取引の停止と2人での復帰、検証のあとの証憑の変更、二重発行と二重計上、合わない登録簿の答え、API のない登録簿、ジャーナルの再生 |
| `tests/integration/credit-rights-api.test.mjs` | 1 | HTTP での提出、検証、模擬の登録簿による発行、出品、照合の食い違い、2人での復帰 |
| `tests/integration/credit-package.test.mjs` | 13 | 検証のパッケージと検証ツール（[BUYER_VERIFICATION_V2](BUYER_VERIFICATION_V2.md) の10章） |
| `tests/integration/carbon-views-api.test.mjs` | 3 | 方法論の登録簿の公開の経路、すべての版での算定と価値評価、公開のシミュレーションの範囲 |
| `tests/integration/rights-walk.test.mjs` | 2 | seed で決まる無作為の歩行で性質が保たれること、履歴の検査が飛んだ状態や終わったあとの記録を見つけること |
| `tests/research/phase4-notebooks.test.mjs` | 2 | 6つのノートブックが実行済みでエラーの出力がなく、データの区別を書いていること、データを作る補助のスクリプトが決定的なこと |

既存のテストのファイルで変えたのは `tests/integration/institutional.test.mjs` の1か所です。すべてのコマンドの安全上の分類を確かめるテストに、足した3つのコマンド（`SUBMIT_CREDIT_EVIDENCE`、`UPDATE_CREDIT_EVIDENCE`、`REQUEST_CREDIT_TRANSITION`）を断るときの入力を加えました。テストを外したり、条件を緩めたりはしていません。

テストとベンチマークで見つけて直した不具合は次のとおりです。

- 検証ツールが包含証明の木の大きさを葉の数と比べていなかった。性質のテストで見つけた
- 検証ツールが `uncertainty.quantity_is_lower_bound` を確かめていなかった。性質のテストで見つけた
- 公開のシミュレーションの経路が、品質を比べるときの手数の上限をシミュレーションを実行したあとに確かめていた。市場の経路のベンチマークで見つけ、計算の前に確かめるように直した

確かめていないことは、Node.js 20 と 24 でのローカルの実行、Firefox、Safari、実際のスマートフォン、実在の登録簿とチェーン、同時の利用者による負荷です。

### Phase III追補　画面と承認内容の照合

| 検査 | 結果 |
| --- | --- |
| Node.js 24.22.3 のローカル全体テスト | 210/210件。HTTP API E2Eは5/5件 |
| 既存と追加のブラウザーE2E | 既存36/36項目、追補7/7項目。Playwright 1.63.0 |
| 既存CLIデモ、A〜DとP82の正しさの検査、OpenAPI | 成功。OpenAPIの再生成後の差分なし |

ブラウザーで、固定価格と相対取引の法人承認、模擬登録簿による償却確認、ポリシーの予約と再適用、異議申立て、審査後の同一注文の再試行、375px幅での表示を検証しました。[Phase III実装報告](PHASE_III_IMPLEMENTATION_REPORT.md) · [CIの実行結果](https://github.com/Takzin1/NaFT-Market/pull/1/checks)

## Carbon Exchange の Phase III（2026-12-08）

| 検査 | 結果 |
| --- | --- |
| Node.js 20.20.2 / 22.23.5 / 24.22.3 | 各209/209（既存192件、新規17件、失敗・スキップ0） |
| HTTP API E2E（上の209件に含まれる） | 4/4。相対取引と競合、RFQ期限の自動解除、確認の通知と障害、固定価格・板・償却の回帰 |
| ブラウザーE2E（別実行） | 16/16、13/13、7/7。Playwright 1.63.0、Chromium 153.0.8010.12 |
| ベンチマーク | A・B・C・DおよびP82の正しさの検査に成功。Phase IIIの測定条件と数値は実装報告に記載 |
| デモとOpenAPI | 既存CLIデモ2件が成功、OpenAPI再生成の差分なし |

参加者の状態遷移、コマンドの適格性、法人の承認、ポリシーの再生と異議申立て、期限索引、fsync障害、混在ジャーナルを検証しました。OpenAPIの回帰テストでは、従来の内部コマンドに加え、新しいプロセス内の期限処理もHTTPに出ていないことを確認します。[実装報告](PHASE_III_IMPLEMENTATION_REPORT.md) · [GitHub Actions](https://github.com/Takzin1/NaFT-Market/actions)

## Carbon Exchange の Phase II（2026-12-08）

| | 転記の直後（`324482b`） | Phase II（このブランチ） |
| --- | ---: | ---: |
| `npm test`（node:test のテストケース） | 170 passed | 192 passed / 0 failed |
| ブラウザの E2E（`npm run test:e2e`） | 16、13、7 | 16/16、13/13、7/7。新しいコマンドの画面はまだないため、E2E は新しいコマンドを通らない |
| `bench:quick`、`bench:p82:quick` | 合格 | 合格（`bench:quick` は NaFT の `28c5edc` の作業ツリーを `--naft` で渡した） |
| `npm run demo` / `demo:connected` | 成功 | 成功 |
| OpenAPI の文書 | — | 新しいルートを足して再生成し、コミットした |

| Node.js | ローカル（このマシン） |
| --- | --- |
| 20.20.2 | `npm test` 192/192（`npx node@20` で実行） |
| 22.23.4 | `npm test` 192/192、E2E、`bench:quick`、`bench:p82:quick`、デモ |
| 24.22.1 | `npm test` 192/192 |

足したテストは22件です。内容は [PHASE2_MARKET_FOUNDATION](carbon-exchange/PHASE2_MARKET_FOUNDATION.md) の11章にあります。

| ファイル | 件数 |
| --- | ---: |
| `tests/integration/exchange.test.mjs` | 16 |
| `tests/integration/exchange-http.test.mjs` | 4 |
| `tests/recovery/version-upgrade.test.mjs` | 2 |

既存のテストで変えたのは `tests/security/signed-transport.test.mjs` の1か所です。署名の最後の2文字を `AA` に置き換える改ざんは、署名の最後のバイトが0のとき改ざんにならず、ランダムな鍵ではおよそ256回に1回失敗していました。Node.js 24.22.1 で1回失敗して気づき、最初と最後のバイトの1ビットを反転させる形に変えました。検査は残し、条件は緩めていません。

新しいコマンドの処理時間と処理量はまだ測っていません。

## P83、P84（2026-12-07）

| | P82（`2ffb052`） | P83、P84（このブランチ） |
| --- | ---: | ---: |
| `npm test`（node:test のテストケース） | 117 passed | 170 passed / 0 failed |
| ブラウザの E2E（`npm run test:e2e`） | P81 の 16 steps と P82 の 13 steps | P81 の 16 steps、P82 の 13 steps、審査員向けのデモの 7 checks（5つの場面、375px の幅、ブラウザのエラーと不変条件）がすべて成功 |
| P84 の Python オラクル | — | 正解のラベルが JavaScript の正解とエンジンの判定に一致し、実験の混同行列を数え直して一致 |
| ベンチマークの正しさの検査 | `bench:quick` と `bench:p82:quick` 合格 | 同じく合格（`bench:quick` は NaFT の `28c5edc` の作業ツリーを `--naft` で渡した） |
| TLA+ の速い検査（`npm run formal`） | — | 22件がすべて期待どおり |
| 研究の実験の小さい規模 | — | A〜D の比較（`--quick`）で失敗0件、`research:quick` で212の検査に合格、`research:external` の結果がコミットしたファイルと一致 |
| `npm run demo` / `demo:connected` | 成功 | 成功 |
| OpenAPI の文書の差分 | なし | なし（再生成した文書と一致） |

| Node.js | ローカル（このマシン） |
| --- | --- |
| 20.20.2 | `npm test` 170/170 |
| 22.23.4 | `npm test` 170/170、E2E 16/16、13/13、7/7、`bench:quick`、`bench:p82:quick`、デモ、OpenAPI の差分、TLA+ の速い検査、研究の実験の小さい規模 |
| 24.22.3 | `npm test` 170/170 |

すべての検査（23件）と大きな規模の実験は、手で起動するワークフロー（`research-full.yml`）で実行します。2026-12-07 にローカルで実行した結果は [P84_RESEARCH_REPORT](P84_RESEARCH_REPORT.md) にあります。

追加したテストは次の53件です。

| ファイル | 件数 | 内容 |
| --- | ---: | --- |
| `tests/unit/evidence-graph-control.test.mjs` | 6 | グラフの逆引きと最短の経路、グラフの検証、ハッシュ、制御エンジンの判断、来歴だけの変更から止める判断への引き上げ、不正なイベントの拒否 |
| `tests/unit/incremental-engine.test.mjs` | 9 | 差分の評価（値の吸収、失効、規則の変更）、キャッシュのキー、宣言した入力の照合、知らない変更の扱い、グラフの構築の拒否、B と D と正解の一致、最悪の場合 |
| `tests/unit/external-settlement-sim.test.mjs` | 11 | 確定を待つ方針、再編成、確定のあとの取り消し、停止中の資産の支払、確認の数による方針の誤った記帳の報告、不正な入力、シードの再現性、ネットワークと鍵のコードがないこと |
| `tests/integration/evidence-control.test.mjs` | 14 | 場面ごとの判断、来歴だけの変更、安全側の条件、エポックの照合、保留した決済の解除、判断の記録の再現 |
| `tests/integration/node-delta-http.test.mjs` | 1 | ノード単位のイベントは HMAC の署名とループバックだけ。中継、判断の記録、影響の画面は職員だけ |
| `tests/integration/snapshot-recovery.test.mjs` | 6 | スナップショットと残りの再生、改ざんの注入、読めないものや古いものの扱い、確認と使用のあいだの差し替え、チェックポイントのコマンド、エンコードの範囲 |
| `tests/security/signed-transport.test.mjs` | 4 | 署名の検証、署名なしのイベントへの格下げの防止、鍵の交代と失効、鍵のルートの権限 |
| `tests/research/continuum-oracle.test.mjs` | 2 | Python のオラクルによる正解の作り直しと、混同行列の数え直し |

既存の 117 件はすべて成功しました。既存のテストのファイルで変えたのは次の4つで、テストを外したり、条件を緩めたりはしていません。

- `tests/helpers.mjs`：ノード単位のイベントを作る関数を足した。
- `tests/http-helpers.mjs`：テスト用のサーバーに、ノード単位のイベント、研究の要約、署名の鍵を渡せるようにした。
- `tests/integration/api.test.mjs`：プロセスだけが記録するチェックポイントのコマンド（`RECORD_CHECKPOINT`）を、HTTP で呼べるコマンドの一覧の対象から外し、HTTP のルートがないことを確かめる検査を足した。
- `tests/security/authz-boundaries.test.mjs`：判断の記録の ID と、状態の指紋にエポックと判断の記録を加えた。全ルートと全利用者の組み合わせはルートの表から作るため、P83 のルートも対象に入っている。

P83 で見つけて直した問題は [P83_IMPLEMENTATION_REPORT](P83_IMPLEMENTATION_REPORT.md) の6章にあります。

## P82（2026-12-01）

| | P81.5（`4646291`） | P82（このブランチ） |
| --- | ---: | ---: |
| `npm test`（node:test のテストケース） | 86 passed | 117 passed / 0 failed |
| ブラウザの E2E（`npm run test:e2e`） | 16 steps | P81 の 16 steps と P82 の 13 steps がすべて成功 |
| 分配の Python オラクルとの比較 | — | 1,503 件が一致 |
| ベンチマークの正しさの検査 | `bench:quick` 合格 | `bench:quick` と `bench:p82:quick` 合格 |
| `npm run demo` / `demo:connected` | 成功 | 成功 |
| OpenAPI の文書の差分 | なし | なし（再生成した文書と一致） |

| Node.js | ローカル（このマシン） |
| --- | --- |
| 20.20.2 | `npm test` 117/117、`bench:p82:quick` 合格 |
| 22.23.4 | `npm test` 117/117、E2E 16/16 と 13/13、`bench:p82`（15回）合格 |
| 24.22.3 | `npm test` 117/117、`bench:p82:quick` 合格 |

推奨は Node.js 22 か 24 です。20 は `package.json` で対応の範囲に入っていますが、2026年4月にサポートが終わっています。GitHub Actions の結果は PR の画面で確かめます。

追加したテスト（31件）：

| ファイル | 件数 | 内容 |
| --- | ---: | --- |
| `tests/unit/distribution.test.mjs` | 6 | 金額の例、同順位、円の単位と端数、不正なポリシーの拒否、性質テスト 3,000 件、Python オラクルとの比較 |
| `tests/unit/rails-calendar.test.mjs` | 6 | 決済手段の性質、模擬のステーブルコインの接続の形、実行の結果、カレンダー、振込日、ソースの静的な検査 |
| `tests/integration/distribution.test.mjs` | 14 | 決済と分配、ポリシーの規則、10のシナリオ、決済手段と営業日、保留分の払い出し、明細の分離、600 操作のランダムな交錯（毎操作後に不変条件を照合） |
| `tests/recovery/distribution-recovery.test.mjs` | 4 | ジャーナルのすべての接頭辞からの再生、台帳の更新中の障害、ジャーナルの追記中の障害、SIGKILL（3回） |
| `tests/security/authz-boundaries.test.mjs` | +1 | HTTP での明細の分離、公開の応答に分配の情報がないこと、OpenAPI の認証の指定 |

既存の 86 件は変えずにすべて成功しました（`tests/helpers.mjs` に P82 の利用者と準備の関数を足し、`authz-boundaries` の ID の対応と状態の指紋に P82 の記録を加えました）。全ルートと全利用者の組み合わせのテストは、ルートの表から作るため、P82 のルートと利用者も対象に入っています。

環境の注意：`npm run bench:quick`（P81 のベンチマーク）の B は、`../NaFT` があるときだけ実行します。そのチェックアウトが、`fixtures/naft/` を書き出したコミット（`28c5edc`）と違うと、同じパッケージのハッシュに別のソースのコミットの固定値ができ、`PIN_CONFLICT` で止まります。P81.5 のコミット（`4646291`）でも同じで、P82 の変更による問題ではありません。NaFT を `28c5edc` にした作業ツリーを `--naft` で渡すと、Node.js 20、22、24 のどれでも合格しました。CI には NaFT のチェックアウトがないため、B は実行されません。

P82 で見つけて直した問題は [P82_IMPLEMENTATION_REPORT](P82_IMPLEMENTATION_REPORT.md) 6章にあります。

テストの件数を増やすことは目的にしていません。不変条件（[コード監査](CODE_AUDIT_P81.md) の7項目）と、障害が起きたときの安全性を重点に確かめました。

## 結果

| | 改造前（`main` @ `a51566f`） | P81 初版（`d958503`） | 品質確認後（このブランチ） |
| --- | ---: | ---: | ---: |
| `npm test`（node:test のテストケース） | 21 passed | 71 passed | **86 passed / 0 failed** |
| うち既存2ファイル | 21 | 21（無変更） | 21（無変更） |
| 実ブラウザ E2E（`npm run test:e2e`） | — | 14 steps | **16 steps passed / 0 failed** |
| `npm run demo` / `demo:connected` | 成功 | 成功 | 成功 |
| ベンチマークの正しさの検査（`bench:quick`） | — | 合格 | 合格 |

テストケース1件の中に、多数の `assert` を含みます。件数は node:test の test 単位です。

## Node.js のバージョン別

| Node.js | ローカル（このマシン） | GitHub Actions（PR #3） |
| --- | --- | --- |
| 20.20.2 | 86/86、デモ、bench:quick：成功 | `test (20)`：成功 |
| 22.23.4 | 86/86、E2E 16/16、デモ：成功 | `test (22)`：成功。`e2e`（Node 22）：下記 |
| 24.22.3 | 86/86、デモ、bench:quick：成功 | `test (24)`：成功 |

次の点を補足します。

- Node.js 20 は 2026年4月にサポートが終了しています。`package.json` の `engines` が `>=20` であるため、互換性の確認として CI に残しています。
- ローカルの 20 と 24 は nodejs.org の公式アーカイブを `SHASUMS256.txt` で照合して使いました。SHASUMS の GPG 署名は検証していません。
- NaFT 側（`bash tests/run.sh`）はローカルの Node 22 と 24 で成功しました。PR #136 の CI（Node 24、ブラウザのスモークテスト、KPI 再現性）も成功しています。

## 回帰検査

- 既存の2ファイル（21件）：`tests/market.test.mjs`、`tests/naft-receipt-adapter.test.mjs` は無変更で通過しています。
- 既存の CLI：`src/cli.mjs` と `scripts/connect-naft.mjs` も無変更で動きます（Node 20、22、24）。
- 画面のフロー：完成条件の12ステップは、品質確認後の画面でも E2E で通過しています。

## ファイル別の内容

| ファイル | 件数 | 確認すること |
| --- | ---: | --- |
| 既存2ファイル | 21 | 既存の回帰テスト（変更なし） |
| `tests/unit/foundations.test.mjs` | 10 | 正規化 JSON（NaFT の Envelope 17件とハッシュ一致）、金額と丸め、スキーマ、ID、トランザクション、台帳、監査ログとジャーナルの改ざん検出 |
| `tests/unit/engines.test.mjs` | 12 | 価格の健全性、照合（価格・時間優先、部分約定、全数量のみのロット、自己取引防止）、Gateway の全検査、連番、HMAC、影響範囲、決済モード |
| `tests/integration/market-service.test.mjs` | 15 | 完成条件、方法論の変更、イベントの重複・欠落・遅延、権利・登録簿、二重売却・二重計上、冪等性、価格停止・市場停止・決済失敗、ジャーナルの再生、性質テスト（1,500操作） |
| `tests/integration/api.test.mjs` | 3 | OpenAPI と実装の一致、HTTP での完成条件、秘匿 |
| `tests/security/api-security.test.mjs` | 6 | Host、Origin、本文、セッション、RBAC、内部イベント、レート制限、ヘッダー |
| `tests/integration/concurrency.test.mjs` | 4 | 同時買い注文、同一キーの同時送信、失効と注文の競合、2つ目のプロセスの拒否 |
| **`tests/security/authz-boundaries.test.mjs`** | 4 | 下記 |
| **`tests/integration/revocation-races.test.mjs`** | 6 | 下記 |
| **`tests/recovery/crash-recovery.test.mjs`** | 5 | 下記 |
| `tests/e2e/market-web.e2e.mjs` | 16 steps | 完成条件、停止の理由と次の手順の表示（P81.5 で追加）、証憑の秘匿、保留中の決済の取り消し、キーボードでのフォーカス、375px での表示、コントラスト、終了時の不変条件 |

### authz-boundaries（追加）

- 経路と利用者の全組み合わせ：経路表（42経路）と、5人の利用者＋未ログインの組み合わせを、経路表とコマンドのロールから**導出**して検査します。
  - 権限がなければ成功しないこと
  - 拒否（401・403）のときに業務状態が一切変わらないこと
  - 権限があれば 401・403 にならないこと
- ロールの包含：HTTP 側のロールの制限がサービス側のコマンドのロールを超えないこと。
- テナント分離：他社の注文・決済・資産・未出品の証憑に対しても、存在しない ID と同じ 404 とエラーコードを返し、状態を変えないこと。
- 内部署名の境界
  - 時刻窓の端（±5分ちょうどは受理、1ms 超えると拒否）
  - 時刻ヘッダーは厳密な10進数だけを受け付ける
  - 別の鍵・別の本文・別の時刻・大文字や短い16進の署名は拒否
  - 処理済みの連番を別の event_id で再送しても、停止処理は起きない

### revocation-races（追加）

各ステップで不変条件をすべて検査します。

- 再試行待ちの決済が失効に遭遇したとき
  - 保留になり、CLEARING に両方の資金と資産が残る
  - 再試行・解除・新規約定のいずれも拒否される
  - 巻き戻しでは双方に返却され、手数料はかからず、約定記録は変わらない
  - 後継の取り込みと人の再開判断の後に解除すると、決済が完了する
- 部分約定や待機中の注文がある状態で失効したとき：すべて取り消され、拘束は正確に解放される。失効前に取った見積では注文できず、無関係の資産は取引を続けられる。
- イベントなしに条件を失ったとき：権利確認の期限が切れた後の再試行は保留になる。修正前は決済が完了していた。
- ランダムな交錯（700操作）：注文・取消・決済失敗の注入・再試行・資産イベント・再開・解除と巻き戻し・償却・見積を混ぜて実行し、毎操作後に次を検査します。
  - 不変条件
  - 停止中の資産では約定も受け渡しも起きないこと

  実行例：約定33、イベント31、再開34、拒否180。

### crash-recovery（追加）

- 実サーバーの SIGKILL：同時に160件の注文を送り、50件の応答が返った時点で SIGKILL します。これを2サイクル行い、次を確認します。
  - 再起動すると、古いロックを引き継いで起動する
  - 応答した注文はすべて残っている
  - 同じキーでの再試行は、応答済みなら同じ結果を返し、応答していなければ1回だけ実行される
  - 注文数が「受け付けたキーの数」と一致する
  - 不変条件が成立し、正常終了でロックが消える
- ジャーナルの損傷
  - 途切れた最終行は正確なバイトで隔離され、状態は一致し、書き込みも再開できる
  - 改行付きの不正な行、行の途中の改変、行の削除は起動を拒否する（実際の `main.mjs` でも、終了コード1と理由の表示を確認）
- ロック
  - 死んだ pid のロックは引き継ぐ
  - 生存中・別ホスト・読めないロックは拒否する
  - 運用中にロックを奪われたら書き込みを停止する
  - 自分が所有していないロックは削除しない
- 追記の失敗：部分書き込み、fsync の失敗、切り詰めの失敗の3通りで次を確認します。
  - メモリは直前の確定状態に戻る
  - ファイルは元のサイズに切り詰められる（切り詰めの失敗時は再起動で隔離）
  - 以後の書き込みは停止する
  - 再起動後の状態は応答済みの状態と完全に一致する
  - 別の書き手による追記を検知して停止し、そのバイトには触れない
- 再生：同じ設定では同じ状態になり、手数料の設定が変わると `JOURNAL_REPLAY_DIVERGED` で拒否する。

## テストで見つけて直した不具合

P81 初版で見つけた6件は初版の報告どおりです（連番のリプレイ、ペイロードの参照共有、中継の応答形式、`null` の表示、登録の O(N²)、LCG の偏り）。

品質確認で見つけた10件は [コード監査](CODE_AUDIT_P81.md) の表を参照してください。主なものは次のとおりです。

- 異常終了後に起動できない
- 追記の失敗でジャーナルが壊れる
- 条件を失った後でも決済が完了する
- 時刻ヘッダーの緩い解析
- 未出品の証憑が他社に見える
- 列見出しにコードが表示される
- CI での E2E の時間依存

## 検証していないこと

- Firefox、Safari、実機のモバイル、スクリーンリーダーでの操作（コントラストやタップ領域は自動の測定のみ）
- 本番相当の認証・ネットワーク・ストレージ、電源断（fsync の失敗は故障注入で模擬）
- 複数ホストでの共有ストレージ、外部のセキュリティ審査、長時間の負荷試験
- 実際の NaFT サービスとのライブ連携（オフラインのバンドルのみ）
