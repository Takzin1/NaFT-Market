# 買い手の検証 バージョン3

PROJECT VERITAS の Gate D で作った、クレジットの検証パッケージの検証ツールの第3バージョンについて書きます。パッケージの形式はバージョン2（`nftm-credit-verification-package/2`）のままで、市場が作るものは変わりません。変わったのは検証ツールが返す報告で、バージョン2のすべての検査に加えて、買い手がパッケージとは別の経路で集めた材料と突き合わせ、結果を7つの観点と市場での適格性に分けて返します。

- 検証ツール: `tools/credit-verifier/verify-credit-package-v3.mjs`（報告の形式は `nftm-credit-package-verification/3`）
- バージョン2の検証ツール: `tools/credit-verifier/verify-credit-package.mjs`（変えていません）
- 独立した Python の検査: `tests/oracle/buyer_v3_oracle.py`

文書、資産、登録簿、検証の報告書はすべて合成のデータです。どの観点の PASS も、市場での適格性の PASS も、購入の判断、認証、登録簿上の保有、法的な権利のどれでもありません。

## 1. 結果の読み方

報告には次の4つが入ります。

| 項目 | 内容 |
| --- | --- |
| `dimensions` | 7つの観点（2章）。それぞれ `PASS`、`FAIL`、`UNKNOWN`、`STALE`、`NOT_APPLICABLE` のどれかと、理由のコードの一覧 |
| `market_eligibility` | 市場での適格性（3章）。値の種類は観点と同じ |
| `human_review_required` | 人が確かめる点があるか。理由は `human_review_reasons` に入ります |
| `decision` | `made_by_verifier: false` で固定です。購入、法的な適格性、認証は人が決めます |

`UNKNOWN` は確かめる材料がないことを、`STALE` は材料が古いことを、`FAIL` は材料どうしが食い違うことを示します。材料がないだけで `FAIL` にはしません（3章、11章のテスト）。

報告にはほかに、法的な権利（`legal_rights`、常に `NOT_ESTABLISHED`）、時刻（`time`、常に `UNVERIFIED`。9章）、追加した検査の結果（`added_checks`）、バージョン2の報告そのもの（`v2`）が入ります。

## 2. 7つの観点

| 観点 | PASS に要ること | PASS にならないとき |
| --- | --- | --- |
| `integrity` | 買い手が信頼する鍵で署名され、形式、目録、文書、証憑の根と包含証明、権利の履歴、系譜の構造、記録の整合（バージョン2の検査）と、追加した検査（6章）がすべて通る | 署名が合わない、ほかの検査が通らなければ `FAIL`。署名した鍵を信頼していなければ `UNKNOWN` |
| `reproducibility` | 方法論のパック、計算し直した結果、結果のハッシュ、不確実性、系譜の値（バージョン2の検査）が通る | どれかが通らなければ `FAIL` |
| `provenance` | 鍵がパッケージと別の経路で届き、鍵の履歴で受け付けられ、証憑の文書を買い手が別に手に入れた原本と比べて一致した（または証憑の根をピンで控えていた） | 鍵の経路が同じ、鍵の履歴がない、原本と比べていなければ `UNKNOWN`。失効した鍵、ピンや原本との不一致は `FAIL` |
| `attestation` | 検証で認めた結果が現在の結果と同じで、買い手が検証の報告書を別に受け取り、そのハッシュが記録と一致した | 報告書がない、または同じ経路で受け取ったなら `UNKNOWN`。認めた結果が古い、報告書が一致しないなら `FAIL` |
| `registry` | 市場の照合に問題がなく、買い手が登録簿から別に受け取った明細が登録簿の記載と合い、明細が新しい | 明細がなければ `UNKNOWN`、古ければ `STALE`、数量、保有者、状態が合わなければ `FAIL`。登録簿の記載がなければ `NOT_APPLICABLE` |
| `rights` | 記録の状態が `ISSUED`、`LISTED`、`TRANSFERRED` のどれかで、取引の数量が発行量を超えず、二重の発行、計上、移転の指摘が開いていない | ほかの状態（`RETIRED`、`DISPUTED`、発行の前など）や指摘があれば `FAIL` |
| `freshness` | パッケージが新しく（既定では7日以内）、使った方法論より新しいバージョンがなく、買い手が見たことのある履歴より古くない | 古ければ `STALE`。パッケージの時刻が検証ツールの時計より先なら `UNKNOWN` |

`rights` の PASS が示すのは、市場の記録が移転できる状態にあることだけです。市場の単位やトークンを持つことは、登録簿上の保有でも法的な権利でもありません。

## 3. 市場での適格性

適格性は次の規則で決めます（`decideEligibility`）。

1. 記録が `RETIRED` か `INVALIDATED` なら、または買い手の明細で登録簿の状態が `RETIRED` なら、ほかの結果によらず `FAIL` にし、`never_purchasable: true` を付けます。
2. それ以外で7つの観点がすべて `PASS` でも、記録が `LISTED` でなければ `FAIL`（`NOT_LISTED`）にします。
3. それ以外は観点のうちいちばん悪い値にします。悪い順に `FAIL`、`STALE`、`UNKNOWN` です。`NOT_APPLICABLE` が残れば `UNKNOWN` にします。

1つの観点の PASS だけで適格性が PASS になることはありません。7つの観点の値の 78,125 通りと7つの記録の状態のすべての組（546,875 通り）で、PASS になるのは、すべての観点が PASS で記録が `LISTED` の1通りだけでした。どれか1つの観点を悪くしても適格性が良くなる組はなく、`FAIL` と `STALE` がなければ結果は `UNKNOWN` で、`FAIL` にはなりません（`tests/unit/buyer-v3-eligibility.test.mjs`）。

適格性が PASS でなければ `human_review_required` は `true` です。PASS でも、退役した鍵の署名（9章）、研究上の推計より多い申告、記録の `review_flags` があれば `true` にします。

## 4. 買い手が別に集める材料

| 材料 | 入れ方 | 使う観点 |
| --- | --- | --- |
| 信頼する鍵とアンカー | `--trust trust.json`（`nftm-buyer-trust/1`。パッケージの鍵の `package_keys` と、Gate C の MARKET_PACKAGE の領域のアンカーの `anchors`）。バージョン2の `keys.json` も読めます | `integrity`、`provenance` |
| 市場の信頼の束 | `--trust-bundle bundle.json`（Gate C の `nftm-trust-bundle/1`。鍵の履歴と証明書） | `provenance` |
| 登録簿の明細 | `--registry-statement copy.json`（`{"obtained_via": {"channel": …}, "statement": …}`） | `registry` |
| 証憑の原本 | `--originals 文書のフォルダ --originals-channel 経路`（文書1つにつき JSON のファイル1つ） | `provenance` |
| 検証の報告書 | `--verification-statement ファイル --statement-channel 経路` | `attestation` |
| ピン | `--pins pins.json`。バージョン2の4つに加え、以前に見た履歴の位置 `history_position`（`{"seq", "entry_hash"}`） | `provenance`、`freshness` |

鍵は2つのどちらかの経路で信頼します。

- 鍵そのものを、経路の名前を付けて `package_keys` に入れる
- MARKET_PACKAGE の領域のアンカーを `anchors` に入れ、信頼の束の鍵の履歴にある、そのアンカーが署名した証明書で鍵を確かめる（Gate C の `REGISTER_CERTIFIED_SIGNING_KEY`）

経路の名前が `BUNDLED_WITH_ARTIFACT`、`SAME_RESPONSE`、`UNDECLARED` のどれか、またはパッケージの経路（既定は `MARKET_API`）と同じなら、その材料は独立していないとみなします。信頼する鍵とパッケージを同じ経路で受け取っただけでは、`provenance` は `UNKNOWN` のままです。

原本との一致が示すのは、買い手が手に入れたバイト列とパッケージの文書が同じことだけです。原本そのものが本物か、観測が事実かは示しません。原本と比べていなければ、報告には `INCLUDED_COPIES_ONLY`（パッケージに入っていた写しだけ）と書き、内容を確かめたとは書きません。検証の報告書も同じで、受け取っていなければ `HASH_RECORDED_ONLY`（ハッシュが記録されているだけ）と書きます。

## 5. バージョン2との互換

パッケージの形式は変えていません。バージョン3の報告の `v2` には同じ鍵で検証したバージョン2の報告がそのまま入ります（テストで一致を確かめています）。バージョン2の `keys.json` だけを渡すと、鍵の経路が分からないため `provenance` は `UNKNOWN` になりますが、バージョン2の判定は PASS のままです。

| 終了コード | 意味 |
| --- | --- |
| 0 | どの観点も `FAIL` でない。`UNKNOWN` や `STALE` があっても0です |
| 1 | どれかの観点が `FAIL`。`--require-eligible` を付けたときは、適格性が PASS でなければ1 |
| 2 | 使い方の誤り、または読めない入力 |

バージョン2の検証ツールが FAIL にする、信頼していない鍵の署名は、バージョン3では `integrity` を `UNKNOWN` にします。署名した人が分からないことは、パッケージが壊れていることとは別に扱うためです。

## 6. 追加した検査

| 検査 | 確かめること |
| --- | --- |
| `LINEAGE_DERIVED_VALUES` | 系譜のうちバージョン2が計算し直さなかった6つのノード（活動の記録、検証、クレジット、早期の検査、適用の検査、証憑の種類の検査）の値のハッシュを、パッケージのほかの節から計算し直して比べる |
| `LINEAGE_FORMULA_EDGES` | 計算のノードの辺が、方法論の式が読む入力、パラメータ、ほかの式と、適用の検査だけを指しているか |
| `METHODOLOGY_VERSION_LINKS` | 方法論の各バージョンが置き換えるバージョン（`supersedes`）が一覧にあり、循環していないか |
| `EVIDENCE_VERSION_TIMES` | 文書の各バージョンの時刻が正しい形で、順に並び、パッケージを作った時刻より後でないか |
| `REGISTRY_STATEMENT` | 買い手の明細と登録簿の記載（数量、保有者、状態、クレジットの ID、1つのクレジットに記載が2つないか）を比べる。明細が照合に使ったものと同じなら（ハッシュで判断）、照合の実行の記録（`source`、`as_of`、`run_at`、`matched`）も比べる |

最初の4つは `integrity` に入ります。どれもパッケージの中の値どうしを比べるため、署名の鍵を持つ人が内部で矛盾のない値をそろえれば通ります。

## 7. 署名者が変えても検出できない値

バージョン2と同じ方法で測りました。取引のあとの森林のクレジットのパッケージにある 902 個の値を1つずつ変え、信頼する鍵で署名し直して検証します。バージョン2では 781 個を検出し、121 個は検出できませんでした（バージョン2の文書の9章と同じ数です）。この 121 個を次の4つに分けました（`tests/integration/buyer-v3-mutation.test.mjs`）。

| 分類 | 値の数 | 内容 | バージョン3 |
| --- | --- | --- | --- |
| `DERIVED_IN_V3` | 26 | 方法論の `supersedes`、系譜の6つのノードの値のハッシュ、計算のノードの辺の `slot` | 検出します（6章） |
| `NEEDS_BUYER_MATERIAL` | 5 | 照合の実行の `source`、`statement_hash`、`as_of`、`run_at`、`matched` | 照合に使った明細を買い手が渡したときだけ検出します |
| `ENGINE_INTERNAL` | 76 | 系譜の各ノードの `key`（28個）と、計算のノード以外の辺の `slot`（48個） | 検出しません。証憑の DAG の計算の定義を検証ツールに写さないと計算し直せないためです |
| `SIGNER_STATEMENT` | 14 | 記録の `revision`、表示の文（`credit.boundary`、`lineage.schema`、`lineage.note`）、文書の各バージョンの時刻、取引（`quantity_decimals`、各取引の ID、数量、価格、通貨、時刻、`own`） | 形の崩れた時刻だけを検出します。ほかはパッケージの中にほかの記録がなく、署名者の申告でしかありません |

すべての材料を渡すと、バージョン3は 902 個のうち 815 個を検出し、87 個を検出できませんでした。バージョン2が検出した値で、バージョン3が検出しなくなったものはありません。

上の測り方では、文字列は最後の1文字を変えるため、時刻は形の崩れた値になります。時刻を1秒前の正しい形の値に変えて測り直すと、文書の3つの時刻は検出できず、検出は 812 個、検出できないのは 90 個でした。検出の数を増やすために、知らない値を一律に拒む検査は加えていません。

## 8. 独立した Python の検査

`tests/oracle/buyer_v3_oracle.py` は JavaScript の検証ツールとコードを共有しない実装です。正規化した JSON、RFC 6962 の Merkle 根、Ed25519 の署名の検査（RFC 8032 の 5.1.7 節を Python で書いたもの）、鍵の履歴の規則を自分で持ち、数量は既存の `quantification_oracle.py`（`fractions.Fraction`）で計算し直します。

自分で導くのは、目録、署名、証憑の根、権利の履歴、方法論のバージョン、数量と成分、検証、登録簿の記載と照合、記録の状態、取引の合計、ピン、追加した5つの検査、鍵の経路と履歴、7つの観点と適格性です。次の10個のバージョン2の検査の結果は JavaScript の報告から受け取ります。

`SECTION_STRUCTURE`、`EVIDENCE_DOCUMENTS`、`EVIDENCE_PROOFS`、`METHODOLOGY_PACK`、`RESULT_HASH`、`UNCERTAINTY`、`LINEAGE_STRUCTURE`、`LINEAGE_VALUES`、`RECORD_CONSISTENCY`、`RECOMPUTATION`

12通りの材料の組と 902 個の値の変更（計 914 件）で、7つの観点、適格性、人の確認の要否、追加した検査の結果は、すべての件で JavaScript と一致しました。受け取る10個の結果をすべて PASS にして Python だけで検査すると、JavaScript が `FAIL` にした 815 件のうち 320 件を `FAIL` にし、JavaScript が通した件を `FAIL` にしたことはありませんでした。`npm test` では時間を抑えるため、値の変更から決まった乱数で選んだ 141 件と12通りの組（計 153 件）を比べ、`NFTM_V3_FULL=1` を付けるとすべてを比べます。

## 9. 時刻と鍵の扱い

信頼できる外部のタイムスタンプは検証ツールにありません。パッケージを作った時刻と署名の時刻は署名した人が名乗った値で、報告の `time.status` は常に `UNVERIFIED` です。`freshness` の古さもこの名乗った時刻と検証ツールの時計で測ります。

鍵の履歴の規則は Gate C と同じです。

- 失効した鍵の署名は、いつ署名したと名乗っていても `provenance` を `FAIL` にします。
- 退役した鍵の署名は退役より後に署名したと名乗っていれば `FAIL` にします。退役より前と名乗っていれば受け付けますが、その時刻は確かめられないため、`provenance` を `UNKNOWN` にし、人の確認に回します（`SIGNED_WITH_RETIRED_KEY_ON_CLAIMED_TIME`）。Gate C の文書の9章で Gate D に回した点は、この扱いにしました。
- 買い手が以前に固定した鍵の履歴の先頭を延ばしていない履歴は `FAIL` にします。

## 10. 使い方

```
node tools/credit-verifier/verify-credit-package-v3.mjs package.json --trust trust.json \
  [--trust-bundle bundle.json] [--registry-statement copy.json] \
  [--originals 文書のフォルダ --originals-channel 経路] [--verification-statement ファイル --statement-channel 経路] \
  [--pins pins.json] [--now 時刻] [--policy policy.json] [--out report.json] [--require-eligible]
```

npm からは `npm run verify:credit:v3 -- package.json --trust trust.json` で呼べます。`--trust` の代わりにバージョン2の `--trusted-keys keys.json` も使え、`--policy` ではパッケージ、照合、明細の古さの上限（既定ではそれぞれ7日、30日、7日）と、時計のずれの許容（既定では5分）を変えられます。

検証ツールは Node.js の組み込みモジュールと、隣のバージョン2の検証ツールと Gate C の検証ツール（`tools/trust-verifier/verify-trust.mjs`）だけを読み込みます。`tools/credit-verifier/` と `tools/trust-verifier/` を一緒にリポジトリの外に写しても動きます（テストで確かめています）。

## 11. テスト

2026-12-29 に Node.js v22.23.5 と Python 3.13.18（Linux、4コア）で実行し、すべて成功しました。`NFTM_REQUIRE_ORACLE=1 npm test` の全体では 369 件のうち 369 件が成功しました。

`tests/unit/buyer-v3-eligibility.test.mjs`（2件）

1. 適格性の規則を 546,875 通りの組のすべてで確かめる（3章）
2. 1つの観点を悪くしても適格性が良くならない

`tests/integration/buyer-verification-v3.test.mjs`（9件）

1. 別の経路で集めた材料がそろった、掲載中のクレジットは7つの観点がすべて PASS になり、適格性も PASS になる。それでも `decision.made_by_verifier` は `false` で、報告の `v2` はバージョン2の報告と一致する
2. バージョン2の `keys.json` だけでは、バージョン2の判定は PASS のまま、`provenance`、`attestation`、`registry` が `UNKNOWN` になり、適格性は `FAIL` でなく `UNKNOWN` になる
3. 材料を1つずつ除く、または同じ経路で受け取ったことにすると、決まった観点だけが PASS でなくなる（12通り）
4. 原本、報告書、登録簿の数量、保有者、状態、照合に使った明細の食い違いは `FAIL` になる。登録簿で `RETIRED` なら `never_purchasable` になる
5. 鍵の交代のあと、交代の前に署名したパッケージは人の確認に回り、後に署名したパッケージは `FAIL` になる。失効した鍵は `FAIL` になる
6. `RETIRED` は適格にならず、`ISSUED` は掲載されていないため適格にならない。検証のあとに文書を直すと `attestation` と `rights` が `FAIL` になり、方法論に新しいバージョンがあると `freshness` が `STALE` になる
7. 材料を決まった乱数で 200 通りに減らしても、どの観点も良くならず、`FAIL` にもならない
8. Python の独立した検査と一致する（8章）
9. コマンドの終了コード、ファイルの出力、原本のフォルダ、リポジトリの外の写し

`tests/integration/buyer-v3-mutation.test.mjs`（1件）

1. 902 個の値の変更と4つの分類（7章）

## 12. 残っている課題と所有者の確認事項

- 経路の名前は買い手が自分で書く値です。検証ツールは名前を信じて独立性を判断し、本当に別の経路で届いたかは確かめられません。
- API のサーバーはパッケージの署名の鍵を起動のたびにメモリ上で作り、鍵の履歴には登録しません。この状態では `provenance` は `UNKNOWN` のままです。アンカーの証明書を付けた鍵をサーバーに渡す方法（アンカーの秘密鍵はサーバーに置けません）は、所有者の確認事項です。
- 古さの上限の既定（パッケージ7日、照合30日、明細7日）は研究用に置いた値で、根拠のある値ではありません。所有者の確認事項です。
- `ENGINE_INTERNAL` の 76 個は検出できないままです。計算し直すには証憑の DAG の定義を検証ツールに写す必要があり、写すとその部分は市場のコードと独立でなくなります。
- 取引の ID、数量、価格、時刻は署名者の申告のままです。署名したチェックポイント（Gate C）とパッケージを結び付ける方法はまだありません。
- 登録簿の明細は模擬の登録簿のものだけで試しています。実在の登録簿の明細の形式には対応していません。
- Python の検査は10個のバージョン2の検査の結果を受け取ります。その10個はバージョン2のテストと Python の数量の検査（`quantification_oracle.py`）で確かめていますが、この検査の中では独立していません。
