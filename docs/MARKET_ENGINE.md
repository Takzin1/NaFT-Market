# Market Engine

| 項目 | 内容 |
| --- | --- |
| 読み手 | エンジニア、売買の仕組みを確認する研究者や金融機関の担当者 |
| 目的 | 識別子、資産の状態、注文と約定の決まり、トランザクションの範囲、防いでいる競合を説明する |
| 参照するコード | `packages/market-core/market-service.mjs`（コマンドとトランザクション）、`packages/matching-engine/order-book.mjs`（注文板と約定の計画）、`packages/registry-engine/registry.mjs`、`packages/market-domain/asset-model.mjs`、`packages/shared/ids.mjs` |
| 検証の範囲 | `tests/unit/engines.test.mjs`、`tests/integration/market-service.test.mjs`、`tests/integration/concurrency.test.mjs`、`tests/integration/revocation-races.test.mjs`、ベンチマーク A と D |

## 識別子

種類の違う識別子は `packages/shared/ids.mjs` で形式を分け、取り違えると検証で拒否します。

| 識別子 | 形式 | 意味 |
| --- | --- | --- |
| Research Claim ID | NaFT が付ける文字列 | 研究上の評価の単位。取引の単位ではない |
| Evidence Package Hash | 64桁の16進数 | ある時点の証憑パッケージの SHA-256 |
| Methodology ID / Version | `id@version` | 完全に一致するバージョンの方法論 |
| Project ID | `PRJ-…` | 合成のプロジェクト |
| Permanent Field ID | `FLDREF-` と16桁 | 圃場の ID を鍵付きのハッシュで擬似化した参照。元の ID と座標は持たない |
| Registry ID / Serial | `NFTM-SYNTHETIC-REGISTRY` / `SYN-…` | 合成の登録簿だけ |
| Asset / Listing / Order / Trade / Settlement / Retirement ID | `AST-` / `LST-` / `ORD-` / `TRD-` / `STL-` / `RET-` と6桁以上 | 市場の中の識別子 |
| Quote / Re-verification / Alert ID | `QTE-` / `RVR-` / `ALR-` | 見積、再確認の依頼、アラート |

## 資産の状態

資産は次の軸を別々に持ちます。

| 軸 | 取りうる値 |
| --- | --- |
| 研究上の推計 | `NOT_COPIED`（市場の数量に使わない） |
| 認証 | `NOT_CERTIFIED` だけ |
| 登録簿上の発行 | `MOCK_ISSUED` / `MOCK_CANCELLED` |
| 権利 | `MOCK_RIGHTS_CONFIRMED`（期限付き）/ `RIGHTS_EXPIRED` / `RIGHTS_DISPUTED` |
| 償却 | `ACTIVE` / `PARTIALLY_RETIRED` / `RETIRED` |
| 市場 | `LISTABLE` / `SUSPENDED` / `DELISTED` |
| 二重計上のリスク | `LOW_SYNTHETIC_UNIQUE` / `FLAGGED` |
| 証憑 | パッケージの状態（`CURRENT` / `STALE` / `REVOKED` / `SUPERSEDED`）と適格性 |

取引できるかどうかは `tradability()` が、上の各軸、市場の緊急停止、証憑の発信元との通信の有無から毎回求めます。結果をフラグとして保存することはありません。

## 注文と約定

| 項目 | 決まり |
| --- | --- |
| 注文の種類 | 指値だけ。売り注文には出品 ID（`LST-`）が付く |
| 注文板 | 資産と決済通貨の組ごとに1つ。方法論、地域、ビンテージ、権利の条件が違うロットを同じ銘柄にまとめない |
| 優先順位 | 価格優先、時間優先。約定価格は、板で待っていた注文の価格 |
| 部分約定 | `divisible: true` で登録したロットだけ。分割できないロットは全数量どうしの注文だけが約定し、数量の合わない注文は優先順位を保ったまま飛ばす |
| 自己取引の防止 | 同じテナントどうしは約定させず、後から来た注文の残りを取り消す（cancel newest） |
| 拘束 | 売り注文は資産の数量を `RESERVED` へ移す（二重売却を防ぐ）。買い注文は指値での代金と手数料の上限を拘束する。約定か取消のときに使わなかった分を戻す |
| 取消 | 自分のテナントの注文だけ。他のテナントの注文には存在しない ID と同じ `ORDER_NOT_FOUND` を返す |
| 市場の緊急停止 | `HALT_MARKET` で新しい注文と決済を止める |
| 資産の停止 | リスクエンジンが資産を止めると、その資産の未約定の注文を取り消して拘束を戻す |

## トランザクションの範囲

`MarketService.execute(actor, {type, payload, idempotency_key})` は次の順に処理します。

1. 実行者（actor）を確かめる。
2. 冪等キーを調べる。同じキーで同じ要求なら保存した結果を返し、違う要求なら 409 を返す。
3. 本文を複製する。呼び出し側が後から書き換えても影響しない。
4. 権限を確かめる。
5. スキーマで本文を検証する。
6. 処理を実行する（台帳、注文、注文板、決済、停止の更新）。
7. 監査記録を追加する。
8. 冪等キーの記録を保存する。
9. ジャーナルに追記して fsync する。

途中で失敗すると、取り消しログで状態をすべて戻します。拒否したコマンドも拒否として監査記録とジャーナルに残します。ただし、ジャーナルの書き込み自体に失敗したときは拒否の記録も書けないため、書き込みを止めて 503 を返します。

## 防いでいる競合と不正

| 競合や不正 | 防ぎ方 |
| --- | --- |
| 二重売却 | 資産を拘束し、処理を同期的に1つずつ実行する |
| 二重決済 | 決済の状態遷移を確かめ、`SETTLED` からの再試行を拒否する |
| 重複した要求、再送 | 冪等キー。内部イベントは event_id と連番 |
| 残高不足 | 台帳で負の残高を禁止する |
| 自己取引 | 自己取引の防止（STP） |
| プロセス間の競合 | 1つのプロセスだけが書き込むロック。ロックには pid とホストを書き、同じホストで終了済みのプロセスが残したロックは退避してから引き継ぐ。追記のたびにロックの所有とファイルの大きさを確かめ、失っていれば書き込みを止める |
| ジャーナルの障害 | 追記に失敗すると、直前の確定位置まで切り詰めて書き込みを止める（読み取りは続ける）。途中で切れた最終行は起動時に `journal.torn-*.bin` へ移し、それ以外の損傷では起動しない（[CODE_AUDIT_P81](CODE_AUDIT_P81.md)） |
| 条件を失った資産の受け渡し | 受け渡しの直前に資産の条件（証憑、権利の確認、登録簿、リスク）を確かめ直し、満たさなければ保留（`ON_HOLD`）にする |

## 制約

- 成行注文、IOC と FOK、オークション、マーケットメイク、銘柄の集約はありません。
- 1つのプロセスが1つのジャーナルに書き込みます。複数のサーバーへの分散はしません。
- 注文板は配列で、深さ n の板での取消は O(n) です（[ベンチマーク A](BENCHMARK_REPORT.md)）。
