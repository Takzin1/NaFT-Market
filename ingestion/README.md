# Data Ingestion Frontier v1 — ローカル研究用バックエンド

PR #5 の買い手検証の入口。既存の IEEE preview / valuation / buyer verifier を再利用。Node.js 22（node:sqlite 対応版）と Python 3。ネットワークや npm install 不要。

## 実行
```sh
node ingestion/cli.mjs synthetic-lot-v1 json ingestion/fixtures/lot.json /tmp/naft-ingestion
node ingestion/cli.mjs synthetic-lot-v1 csv ingestion/fixtures/lot.csv /tmp/naft-ingestion
node --test ingestion/test/ingest.test.mjs buyer/test/verify.test.mjs valuation/test/engine.test.mjs edge/test/worker.test.mjs
```
JSON結果の pack_path を `node buyer/cli.mjs PACK_PATH --summary` に渡す。合成1.5 tCO2e、仮定3000円/t、期待純額4388円。認証・権利・購入判断ではない。

## 入口と保管
固定の合成ソースID synthetic-lot-v1 のみ。JSON/CSVの単一行、数量はtCO2eの厳密な十進文字列、価格・費用は整数JPY文字列、確率と手数料はbps、基準日はISO日付。CSVは固定ヘッダー・非引用の1行限定。外部ソース登録・Excel・API・バッチは未対応。ソースIDは合成利用の申告に過ぎず真正性を保証しない。実データ・個人情報の投入禁止。

原本と生成パックはSHA-256名のローカルオブジェクト、SQLiteは原本・正規化・パックの対応と受領時刻を索引化する。既存の買い手パック形式は変更せず、原本ファイルハッシュとパックのつながりはローカル索引に保持する（買い手パック単体から原本ファイルまでの完全な再検証は未対応）。同一原本は再実行しても増えない。同じ正規化データのJSON/CSVは同一ロットに紐付く。既存ロットの異なる値は上書きせず隔離。未承認ソースは保存前に拒否し、隔離は理由・ハッシュのみ（原本は保持しない）。ストレージ障害時はエラー。ファイルとDBの横断原子性は保証しない。コミット前停止による孤立オブジェクトは残り得る。ローカル単一管理者用、公開APIではない。

## 次の接続境界
既存edge R2/D1は変更しない。まずローカルの原本/索引分離を実証し、次に専用R2/D1書込アダプタ、監査ログ、認証、権限、ストリーミング、実データ用ライセンス台帳を検証する。外部データの許諾や方法論の確認を先行させる。全国移植・本番・実決済なし。

## Evidence Intake v2 — 合成の稲作CSV

Node.js 22（`node:sqlite` 対応版）または24とPython 3で、リポジトリのルートから実行します。保存先はローカルのSQLiteとSHA-256名のオブジェクトです。

```bash
work=$(mktemp -d)
csv=ingestion/fixtures/rice-intake.csv
source=ingestion/fixtures/rice-source.json
mapping=ingestion/fixtures/rice-mapping.json
repairs=ingestion/fixtures/rice-repairs.json
store="$work/store"

# 原本を点検。ストアは作成されません。
node ingestion/intake-cli.mjs check "$store" "$csv" "$source" "$mapping" > "$work/review-original.json"

# 異常行だけを差し替える設定を付けて再点検。
node ingestion/intake-cli.mjs check "$store" "$csv" "$source" "$mapping" --repairs "$repairs" > "$work/review.json"
review=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["review_sha256"])' "$work/review.json")

# 承認する4行を明示。ここではロットを登録しません。
node ingestion/intake-cli.mjs approve "$store" "$csv" "$source" "$mapping" "$review" \
  ingestion/fixtures/rice-selection.json --repairs "$repairs" > "$work/approval.json"
approval=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["approval_sha256"])' "$work/approval.json")

node ingestion/intake-cli.mjs commit "$store" "$csv" "$source" "$mapping" "$approval" --repairs "$repairs" > "$work/commit.json"
node ingestion/intake-cli.mjs commit "$store" "$csv" "$source" "$mapping" "$approval" --repairs "$repairs" > "$work/retry.json"
node ingestion/intake-cli.mjs reverify "$store" SYN-RICE-A 1 > "$work/reverified.json"

# 同じ既存形式のパックを、元のストアとは別に検証できます。
pack=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["rows"][0]["pack_path"])' "$work/commit.json")
node buyer/cli.mjs "$pack" --summary
```

| 8行の内訳 | 新規 `NEW` | 重複 `DUPLICATE` | 矛盾 `CONFLICT` | 不足 `INCOMPLETE` |
| --- | ---: | ---: | ---: | ---: |
| 原本の点検 | 2 | 1 | 2 | 3 |
| 差し替え後の点検 | 4 | 2 | 0 | 2 |

2、4、5、7行目を承認して4件登録します。再実行は `ALREADY_COMMITTED` になり、件数は4件です。単位違いを含む不足は行番号と理由で確認できます。点検中の行番号は物理行の先頭です。引用フィールド内の改行を数えます。CSV全体を読めない構文エラーや列名の不整合は、ファイル単位で拒否します。

### 差し替えと訂正

- `rice-mapping.json` は列名の対応、列対応の版、数量などの単位と単位設定の版を指定します。行ごとに単位が異なり得る列は `column` で指定できます。設定した単位との不一致を不足として返します。数値の自動換算は行いません。
- `rice-source.json` は出典、取得日、提供者、利用と再配布の条件、データ版を記録します。利用または再配布が不明・不可の場合や、条件の記載がない場合は承認できません。ファイル全体で条件が確認済みの場合も、行別の条件列を指定していれば、その値が `ALLOWED` の行だけを候補にします。
- 原本のCSVはそのまま保管します。差し替えファイルは原本と列対応設定のSHA-256、対象行、変更するセルを指定します。正常行や行の利用条件は差し替えできません。最初の点検で矛盾・不足と判定された行を直し、差し替えを付けて再点検します。
- 登録済みロットと値が異なる行を訂正するには、選択ファイルの該当行に `"supersedes": {"version": 1, "pack_sha256": "旧パックのSHA-256"}` を明示します。旧版への参照から新しい版を追加し、既存のJSON・パックは保存します。同じサンプルで試す場合は、最初の取込後に差し替えなしで原本を点検し、6行目の `current` にある版とハッシュを指定します。登録後は `node ingestion/intake-cli.mjs reverify "$store" SYN-RICE-C 1` と、末尾を `2` に変えた同じコマンドで両版を確認できます。
- 承認は点検結果と選んだ行に結び付きます。原本、出典、列対応、単位、差し替え、または対象ロットの状態が変わると登録を止めます。点検結果と一致しない場合は `RECHECK_REQUIRED` を返します。SQLiteのバッチ処理が途中で失敗した場合は、修復後に同じ承認ハッシュで再実行できます。

### 検証の範囲

```sh
node --test ingestion/test/*.test.mjs buyer/test/verify.test.mjs valuation/test/engine.test.mjs edge/test/worker.test.mjs
```

合成CSVの点検と分類、明示承認、登録と再実行、第二行の登録を失敗させた場合のロールバック、承認後の入力変更、旧版と新版の再検証、原本やパックの破損、Pythonが利用できない場合の拒否を検証しました。既存29件と追加11件の計40件が、Node.js 22.23.5と24.22.3、Python 3.12.14で通りました。

`reverify` はストアで承認と登録の記録を引き、原本と設定から指定版のパックを再構成して照合します。買い手用パック単体は、既存のBuyer Verificationで証憑と参照の一致および仮定に基づく試算の再現を検証できます。受領したハッシュの真正性、認証、法的権利、実勢価格、購入適否は未確認です。旧v1のパックは既存のBuyer Verificationで検証できます。v2の行別の来歴はv2で登録した版に付きます。

本番データ、外部の提供形式、Cloudflareの実環境、ストリーミング、電源断、別ユーザーによる承認分離は未検証です。上限は入力ファイルごとに64 KiBです。ファイルオブジェクトを先に保存するため、異常終了時はSQLiteから参照されないオブジェクトが残ることがあります。再実行では同じハッシュのオブジェクトを再利用します。
