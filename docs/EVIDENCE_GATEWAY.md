# Evidence Gateway

| 項目 | 内容 |
| --- | --- |
| 読み手 | 証憑の検査を確認する研究者、エンジニア、審査員 |
| 目的 | NaFT Core の出力を市場がどう検査して受け取るか、何を証明し何を証明しないかを示す |
| 参照するコード | `packages/evidence-gateway/gateway.mjs`、`adapters/naft-core/evidence-bundle.mjs`、`adapters/bluecarbon/receipt-adapter.mjs` |
| 検証の範囲 | `tests/unit/engines.test.mjs`（全検査と改ざんのパターン）、`tests/unit/foundations.test.mjs`（NaFT が生成した Envelope 17件とのハッシュの一致）、`tests/security/authz-boundaries.test.mjs`（証憑の閲覧範囲） |

市場と NaFT Core の境界はこの Gateway だけです。NaFT のコンパイラ、影響解析、依存関係の解析は再実装していません。NaFT が出した結果をデータとして受け取り、内容の整合と、独立に固定したハッシュで検査します。

## 取り込める形式

| 形式 | 作るもの | 検査 |
| --- | --- | --- |
| Compiler Package Envelope `{package_hash, document}` | NaFT の `compileEvidence` から `exportCompilerPackage` / `exportCompilerRun` | 次の節の表 |
| `naft-edition-bridge-receipt/1`（BlueCarbon Bridge v1） | NaFT の `scripts/bridge-bluecarbon.mjs` | 既存の `inspectNaftReceipt` を変更せずに使う |
| `naft-market-evidence-bundle/1` | NaFT の `scripts/export-market-evidence.mjs`（P81 で追加。NaFT PR #136、未マージ） | ソースコミットと、書き出し時に作業ツリーに未コミットの変更がないこと。研究上の境界の値（認証なし、計算結果 null、発行 0） |

## Compiler Envelope の検査

| 検査 | 内容 |
| --- | --- |
| `SHA256_CANONICAL_DOCUMENT` | `package_hash` が、document の正規化 JSON（キーを整列し、NaN と Infinity を拒否）の SHA-256 と一致する |
| `PINNED_THROUGH_INDEPENDENT_PATH` | ハッシュが、取り込むファイルとは別の経路（市場管理者のピンの登録）で固定されている |
| `SOURCE_REPOSITORY_PINNED` / `SOURCE_COMMIT_PINNED` | `Takzin1/NaFT` と40桁のコミットがピンと一致する |
| `SCHEMA` / `RESEARCH_BOUNDARY` | `naft-evidence-compiler-package-1` で、`formal_certification: false`、`calculation.result: null`、状態が `DRAFT` か `ATTESTED_RESEARCH_PACKAGE` |
| `METHODOLOGY_VERSION_BINDING` | `methodology_id@version` がピンと一致し、`pack_hash` の形式が正しい |
| `CLAIM_BINDING` / `INPUT_FINGERPRINT` | `claim_id` がピンと一致し、活動の ID とも一致する |
| `PROVENANCE_GRAPH` | `provenance_graph_reference` がグラフの SHA-256 と一致する。スキーマと辺の向きが正しく、行き先のない辺がなく、`package:<claim>` のノードがある |
| `EVIDENCE_MANIFEST_HASHES` | 証憑の一覧の各ハッシュが一致し、ID が重複せず、グラフに証憑のノードがある |
| `HUMAN_DECISION_BINDINGS` | 人の判断のハッシュが Claim、入力の指紋、Pack のハッシュと結び付き、判断の値が4種類のどれかである。判断した人の身元は検証できないため、`reviewer_identity_verified: false` と記録する |
| `EVALUATION_SHAPE` | 評価の状態、不足している証憑、未解決の事項の形式 |

検査の結果から、次の値を求めます。

- 適格性（`eligible`）：評価が `AUTO_REEVALUATED` で、未解決の事項がないこと。
- 後継（`supersedes`）：グラフの `supersedes` の辺から求める。
- 圃場の参照：圃場の ID は鍵付きの擬似化した参照（`FLDREF-…`）にだけ変換し、元の ID は保存しない。

## 置き換えの系譜

- 後継のパッケージは、置き換える元のパッケージが取り込み済みで、同じ Claim を指し、まだ別の後継を持たないときだけ受け付けます。
- 受け付けると、元のパッケージは `SUPERSEDED` になります。失効したパッケージは `REVOKED` のままです。
- 二重計上は系譜の起点（`lineage_root`）で判定するので、後継に置き換えても、同じ Claim から2つ目の資産は作れません。

## 依存関係の判定

`graphReaches(record, 'evidence:<id>')` は、パッケージに公開された来歴グラフをたどり、証憑からパッケージのノードへ到達できるかを判定します。グラフを持たない形式（レシート）では `null` を返し、リスクエンジンは影響ありとして扱います。

## 公開する内容（`redactedView`）

公開する内容には生産者の ID、プログラムの ID、圃場の元の ID、面積、正規化した観測データを含めません。グラフの `field:` のノードは擬似化して表示します。`FARMER-DEMO`、`FIELD-NFTM`、`area_ha`、`normalized_data` が出力に現れないことをテストで確かめています。

運用者（市場管理者とリスク管理者）以外の利用者が閲覧できるのは、自分のテナントが取り込んだ証憑と、登録済みの資産の根拠になっている証憑だけです。取り込んだだけで出品していない証憑は、ほかのテナントには存在しない ID と同じ 404 を返します。

## 証明しないこと

ハッシュの一致はピンと同じバイト列であることだけを示します。次のことは証明しません。

- 観測の真正性
- 科学的な妥当性
- 権利の保有
- 認証や発行

このリポジトリのデモではピンのファイルも同じ書き出しの処理で作っています。仕組みの実証であり、独立した信頼の経路の代わりにはなりません（[THREAT_MODEL](THREAT_MODEL.md)）。

## つなぎ方

- 現在：オフラインのファイルの受け渡し（バンドルとピン）。
- 市場の中の内部イベントの経路：HMAC 署名付きで、ループバックからだけ受け付ける HTTP（`POST /api/v1/internal/impact-events`）。
- 未実装：別のホストとの相互認証（mTLS など）と、NaFT のサービスとのライブの同期（[ROADMAP](ROADMAP.md)）。
