# 方法論の登録簿と算定

| 項目 | 内容 |
| --- | --- |
| 読み手 | 方法論のパックを読む、または足すエンジニアと研究者、審査員 |
| 目的 | 方法論のパックの形、読み込みのときの検査、公開の方法論と研究の仮定の区別、算定の手順と結果の状態を示す |
| 参照するコード | `config/methodologies/`、`packages/quantification-engine/`（`methodology-registry.mjs`、`formula.mjs`、`quantify.mjs`）、`tests/oracle/quantification_oracle.py` |
| 検証の範囲 | `tests/unit/quantification.test.mjs`（9件）、ノートブック `notebooks/01_dMRV_Quantification.ipynb`（Python のオラクルとの照合 26件）。2026-12-22 に `feat/verifiable-carbon-infra` で実行しました |

## 1. 考え方

算定の式はコードに書かず、データとして持ちます。方法論の版ごとに1つのパック（JSON）を作り、`config/methodologies/` に置きます。算定はいつも方法論の ID と版の組で引き、「最新の版」を暗黙に使うことはしません。

算定の結果は研究の推計（`RESEARCH_ESTIMATE`）です。推計はクレジット、認証、登録簿の記載のどれでもありません。市場の資産の数量にもならず、資産の数量は登録者が申告した値のままです。

## 2. 3つの出所

パックの `provenance` は次の3つのどれかで、互いに混ぜられません。

| 出所 | 意味 | パラメータに使える状態 | 出典に使える種類 |
| --- | --- | --- | --- |
| `PUBLIC_METHODOLOGY` | 公表された方法論 | `SOURCE_VERIFIED`、`CONFIG_REQUIRED` | `OFFICIAL_DOCUMENT`、`PUBLIC_COMMENT_DRAFT` |
| `RESEARCH_ASSUMPTION` | このリポジトリの研究の手順 | `SOURCE_VERIFIED`、`RESEARCH_ASSUMPTION`、`CONFIG_REQUIRED` | `RESEARCH_PROTOCOL` |
| `SYNTHETIC_TEST` | テストとベンチマークの部品 | `SYNTHETIC` | `SYNTHETIC_PROTOCOL` |

研究の仮定や合成の値を持つパックに `PUBLIC_METHODOLOGY` を付けると、読み込みのときに断ります。フィールドを1つ書き換えるだけでは、研究のパックを公開の方法論に見せられません。

公開の方法論のパックを `EXECUTABLE` にできるのは、公式の文書を SHA-256 と確認の日付で固定し（`OFFICIAL_DOCUMENT`）、使うパラメータがすべて `SOURCE_VERIFIED` のときだけです。それまでは `CONFIG_REQUIRED` のままで、算定の結果はいつも `null` になります。

## 3. 登録しているパック

| パック | 出所 | 状態 | 入力 | 式の数 |
| --- | --- | --- | --- | --- |
| `JCR-AG-005@3.1-reference` | `PUBLIC_METHODOLOGY` | `CONFIG_REQUIRED` | `extension_days` | 0 |
| `NFTM-RES-BIOCHAR@1` | `RESEARCH_ASSUMPTION` | `EXECUTABLE` | `biochar_dry_t`、`carbon_fraction`、`feedstock_type`、`production_energy_mwh` | 5 |
| `NFTM-RES-FOREST@1` | `RESEARCH_ASSUMPTION` | `EXECUTABLE` | `area_ha`、`increment_tdm_per_ha`、`harvest_tdm` | 7 |
| `NFTM-RES-RENEWABLE@1` | `RESEARCH_ASSUMPTION` | `EXECUTABLE` | `net_generation_mwh`、`auxiliary_mwh`、`grid_region` | 4 |
| `NFTM-RES-RICE-WM@1` | `RESEARCH_ASSUMPTION` | `EXECUTABLE` | `area_ha`、`water_management`、`baseline_regime` | 5 |
| `NFTM-RES-RICE-WM@2` | `RESEARCH_ASSUMPTION` | `EXECUTABLE` | 版1の入力と `drainage_days` | 5 |
| `NFTM-RES-SOIL-C@1` | `RESEARCH_ASSUMPTION` | `EXECUTABLE` | `area_ha`、`soc_change_tc_per_ha`、`practice` | 6 |

今の登録簿には `SOURCE_VERIFIED` のパラメータが1つもありません。実行できる6つのパックはどれも、値が仮置きの研究の仮定（`RESEARCH_ASSUMPTION`）で動きます。算定の結果は仕組みの動作を示すだけで、どの営農や事業の削減の効果も示しません。

`JCR-AG-005@3.1-reference` は、意見募集の資料（e-Gov）を出典にした参照用のパックです。URL、SHA-256、確認の日付は NaFT Core の記録（`core/src/methodology-packs.js`）を写したもので、この環境から取り直してはいません。採用された版、適用の条件、係数を確かめていないので、2つのパラメータ（`minimum_extension_days`、`emission_factors`）を `CONFIG_REQUIRED` にし、式は書いていません。

## 4. パックの中身

| フィールド | 内容 |
| --- | --- |
| `methodology_id`、`methodology_version` | パックの ID と版。この組で1つに決まります |
| `provenance`、`status`、`status_reason` | 出所と状態。`EXECUTABLE` でなければ理由が要ります |
| `source_reference` | 出典の種類、題名、URL（`https://` か `urn:`）、文書の SHA-256、確認の日付 |
| `supersedes`、`version_note` | 前の版と、版の違いの説明 |
| `applicable_conditions` | 適用の条件。入力の値をパラメータか定数と比べます（`eq`、`neq`、`in`、`gt`、`gte`、`lt`、`lte`） |
| `monitoring_period` | モニタリングの期間の最短と最長の日数 |
| `inputs` | 申告する入力。種類（`decimal`、`enum`、`boolean`）、単位、必須かどうか、どの種類の証憑が裏付けるか |
| `evidence_requirements` | 必要な証憑の種類 |
| `parameters` | 値、単位、役割（排出係数、GWP など）、状態、出典 |
| `formulas` | 式。`baseline_emissions`、`project_emissions`、`leakage`、`gross_reductions` の4つは必須です |
| `uncertainty` | 相対の半幅のパラメータと、その当て方（`CONSERVATIVE_LOWER_BOUND`） |
| `output` | 単位、小数の桁数、丸め方（`FLOOR`） |

式は JSON の木です。葉は定数（`const`）、入力（`input`）、パラメータ（`param`）、同じパックのほかの式（`ref`）で、節は `add`、`sub`、`mul`、`div`、`min`、`max`、`max0` の7つの演算です。知らない演算やキーがあれば、読み込みのときに断ります。深さは24、節の数は256までです。

## 5. 読み込みのときの検査

登録簿を作るときに、すべてのパックを検査します。食い違いのあるパックは直さずに断り、`PACK_INVALID:<ID>@<版>:<理由>` を返します。主な検査は次のとおりです。

- 式が宣言していない入力やパラメータを読んでいないか。式の参照に循環がないか
- 入力が裏付けにする証憑の種類が、`evidence_requirements` にあるか
- パラメータの状態が出所に合っているか。`CONFIG_REQUIRED` のときだけ値が `null` か
- `EXECUTABLE` のパックが使うパラメータに `CONFIG_REQUIRED` がないか
- 同じ ID と版で中身の違うパックがないか（`PACK_VERSION_CONFLICT`）
- `supersedes` が登録簿にある版を指しているか

パックのハッシュは正規化した JSON の SHA-256 です。算定の結果と検証のパッケージは、このハッシュを記録します。

## 6. 版の違い

`GET /api/v1/methodologies/:id` は、方法論のすべての版と、版のあいだの違いを返します。違いはパラメータ、式、適用の条件、入力、必要な証憑、期間、不確実性、出力の別に、足したもの、消したもの、変えたものを並べます。

`NFTM-RES-RICE-WM` の版1から版2への違いは次のとおりです。

| 区分 | 違い |
| --- | --- |
| パラメータ | `min_drainage_days` を足し、`sf_project` を変えた |
| 適用の条件 | `drainage_minimum` を足した |
| 入力 | `drainage_days` を足した |
| 式、必要な証憑、期間、不確実性、出力 | 変更なし |

版2は差分の再検証を試すために作った版の移行で、どの方法論の公式の改訂でもありません。版2では `drainage_days` のない記録は `MISSING_INPUT`、7日に満たない記録は `NOT_APPLICABLE` になります。ノートブック 01 の ACT-RICE-A1 では、版1の推計が 2.565 tCO2e、版2で `drainage_days` が7のときの推計が 2.052 tCO2e でした。

クレジットの記録は提出のときの方法論の版を持ち続けます。`GET /api/v1/credits/:id/methodology-impact` は、同じ記録をすべての版で算定し直した結果を返す読み出し専用の API で、記録の版は変えません。

## 7. 算定の手順と状態

`quantify(registry, ref, activity)` は1つの活動の記録を、1つの版の方法論で算定します。時計、乱数、ネットワークを使わず、入力も書き換えません。計算は BigInt の有理数で正確に行い、パックの桁数で最後に1回だけ切り捨てます。

検査は決まった順に行い、最初に当たった群で状態が決まります。

| 状態 | 意味 |
| --- | --- |
| `UNKNOWN_METHODOLOGY` | その版のパックがない |
| `CONFIG_REQUIRED` | 確かめていないパラメータか出典が要る |
| `UNSUPPORTED` | パックが実行できない |
| `MISSING_INPUT` | 必須の入力がない |
| `INVALID_INPUT` | 入力の形が違う（例：`area_ha` が `"2,5"`） |
| `INVALID_MONITORING_PERIOD` | 期間の日付が正しくない（終わりが始まりより前など）か、日数がパックの範囲の外 |
| `MISSING_EVIDENCE` | 必要な種類の証憑がない |
| `NOT_APPLICABLE` | 適用の条件のどれかが偽 |
| `COMPUTED` | すべての検査を通った |

`COMPUTED` のほかの状態では、数量はいつも `null` です。人がこの状態を上書きする経路はありません。

`COMPUTED` の結果には、式ごとの値と読んだ名前（`trace`）、入力と証憑の対応（`dependencies`）、全体の量（`gross_reductions`）、不確実性による控除、範囲、数量が入ります。数量は保守側の下限で、全体の量に (1 − 相対の半幅) を掛けて切り捨てた値です。範囲の上限は (1 + 相対の半幅) を掛けて切り上げた値です。ノートブック 01 では6つの `COMPUTED` の活動すべてで、この2つの式が結果と一致しました。

## 8. 証憑の結び付け

証憑の文書は SHA-256 で結果に結び付けます。結果の `evidence_root` は証憑の文書のハッシュから作った Merkle 根で、`result_hash` はそれを含めた結果全体のハッシュです。

算定は文書の中身を読みません。入力の値は活動の記録で申告した値を使い、文書は種類がそろっているかとハッシュだけを見ます。ノートブック 01 では `area_ha` を 2.6 と書いた文書を、申告の値が 2.5 の記録に付けました。結果のハッシュは変わりましたが、推計は 2.565 tCO2e のままでした。文書と申告の値の食い違いを見つけるには、人の確認か、証憑の種類ごとの検査が要ります。今の実装にはありません。

## 9. 独立の計算との照合

`tests/oracle/quantification_oracle.py` は Python の `fractions.Fraction` と `datetime.date` で同じパックを評価するオラクルです。算定のエンジンとコードを共有しません。ノートブック 01 では fixture の8件、面積の6件、期間の4件、版2の排水の日数の8件、合わせて26件で、状態と推計の両方が一致しました。

オラクルが確かめるのは、計算と状態の決まりが2つの実装で同じになることです。パックが元の方法論を正しく表しているかは確かめません。それには元の文書と人の確認が要ります。

## 10. パックを足すとき

1. 出所を決めます。公表された方法論なら、公式の文書を取得して SHA-256 と確認の日付を記録し、係数は一次資料から写します。記憶や二次資料から写した値は使いません。
2. 一次資料を確かめられない係数は `CONFIG_REQUIRED` にし、値を `null` にします。そのパックは `CONFIG_REQUIRED` になり、結果は `null` です。
3. 式を JSON で書き、`npm test` で読み込みの検査を通します。
4. オラクルで同じ活動を算定し、結果が一致することを確かめます。
5. 既存の版は書き換えず、新しい版を足して `supersedes` で前の版を指します。

## 11. 限界

- 実行できるパックのパラメータの値はどれも研究の仮定です。公表された方法論で実行できるものはありません。
- 証憑は中身でなくハッシュと種類で結び付けます（8章）。
- オラクルは計算の決まりを確かめるだけで、方法論の科学的な妥当性は確かめません。
- 公開の方法論の一次資料はこの環境のネットワークの設定で取得できないものがありました（[PHASE_IV_CARBON_AUDIT](PHASE_IV_CARBON_AUDIT.md) の6章）。
