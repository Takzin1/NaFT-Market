# Evidence-aware Market Risk Engine

| 項目 | 内容 |
| --- | --- |
| 読み手 | 証憑の変更と取引の停止の関係を確認する研究者、エンジニア、リスク管理の担当者 |
| 目的 | NaFT Core の変更イベントから、どの資産をいつ止め、どの条件で再開するかを説明する |
| 参照するコード | `packages/risk-engine/risk.mjs`（イベントの検証、連番の判定、影響範囲の解決。いずれも純粋関数）、`MarketService.ingestImpactEvent` / `decideReverification` / `progressAllReverifications` |
| 検証の範囲 | `tests/unit/engines.test.mjs`、`tests/integration/market-service.test.mjs`、`tests/integration/revocation-races.test.mjs`、`tests/integration/concurrency.test.mjs`、ベンチマーク B と C |

## イベント

扱うイベントの種類は次の10個です。

`METHODOLOGY_CHANGED`、`EVIDENCE_UPDATED`、`EVIDENCE_REVOKED`、`FIELD_IDENTITY_CHANGED`、`ACTIVITY_CHANGED`、`PARAMETER_CHANGED`、`HUMAN_ATTESTATION_STALE`、`PACKAGE_SUPERSEDED`、`REGISTRY_STATUS_CHANGED`、`OWNERSHIP_VERIFICATION_EXPIRED`

| フィールド | 内容 |
| --- | --- |
| `event_id` | イベントの識別子 |
| `source` | 送信元 |
| `sequence` | 送信元ごとの連番 |
| `type` | 上の種類 |
| `reason` | 理由 |
| `subject` | 対象（`claim_ids` / `package_hashes` / `evidence_ids` / `methodology_key` / `asset_ids` / `registry_serials` / `new_registry_status`） |
| `analysis` | NaFT の解析結果。Claim ごとの `classification`、置き換え前と後継のパッケージ、変更後の状態、対象の方法論 |

## 処理の流れ

1. 検証：HMAC の署名を確かめます（時刻は ±5分まで）。HTTP ではループバックからだけ受け付け、利用者のトークンは拒否します。続いてスキーマで検証します。
2. 重複と連番を次のように判定します。
   - 同じ `event_id` は1回だけ適用します（`DUPLICATE_EVENT_IGNORED`）。
   - 処理済みの連番を別の event_id で送ってきたら、`EVENT_SEQUENCE_CONFLICT` で拒否します。
   - 連番が飛んだら欠落とみなし、その送信元の資産をすべて止めます。
   - 欠落していた番号が遅れて届いたら、処理したうえで欠落を解消します。
3. 影響を受ける Claim、パッケージ、資産を特定します。
   - `analysis` があるときは、Claim ごとの分類（`SEMANTIC_CHANGE` / `PROVENANCE_ONLY` / `UNAFFECTED`）と置き換え前のパッケージのハッシュで資産を特定し、系譜をたどって照合します。
   - `analysis` がないときは、`claim_ids` の指定を検証内容の変更として扱い、`evidence_ids` の指定は各パッケージの来歴グラフで到達を判定し（グラフがなければ影響ありとする）、`methodology_key` の指定は該当する全パッケージを検証内容の変更として扱います。
   - 資産ごとのイベント（登録簿と権利）には、`asset_ids` か `registry_serials` が必要です。
4. 範囲を広くとった停止：連番の欠落（`EVENT_SEQUENCE_GAP`）か、範囲が分からないとき（`UNKNOWN_IMPACT_SCOPE`）は、その送信元に依存するすべての資産を止めます。ほかの送信元に依存する資産（BlueCarbon のレシートに基づく資産など）は止めません。
5. 資産ごとに次の処理をします。
   - 資産を `SUSPENDED` にして理由を記録する。
   - 未約定の注文を取り消して拘束を戻す。
   - 決済待ちと再試行待ちの決済を `ON_HOLD` にする。
   - 決済済みの約定は変更せず、`SETTLED_TRADE_RISK_NOTICE` を付ける。
   - パッケージを `STALE` か `REVOKED` にする。
   - 再確認の依頼（`RVR-`）を作る。
6. 再開の条件：再確認の依頼ごとに次の条件を記録し、判断のたびに評価します。

| 条件 | 内容 |
| --- | --- |
| `SUCCESSOR_PACKAGE_LINKABLE` | 系譜で最新の後継が `CURRENT`。期待する後継のハッシュがあればそれと一致し、対象の方法論とも一致する |
| `ASSET_EVIDENCE_ELIGIBLE` | 付け替える後継（なければ現在のパッケージ）が適格 |
| `RIGHTS_RECONFIRMED` | 模擬の権利確認が有効期限内 |
| `REGISTRY_ISSUED` | 合成の登録簿での状態が `MOCK_ISSUED` |
| `SOURCE_SEQUENCE_CONTIGUOUS` | 送信元のイベントの欠落が解消している |

7. 人の判断：リスク管理者が `RESUME` / `REQUEST_MORE_EVIDENCE` / `DELIST` のどれかを選び、20文字以上の理由を書きます。
   - `RESUME` は、再開の条件をすべて満たしているときだけ選べます。
   - 来歴だけの変更（`PROVENANCE_ONLY`。自動で再開できる種類）は、条件を満たした時点で自動で再確認し（`AUTO_ELIGIBILITY_RECONFIRMED`）、後継に付け替えます。
   - 検証内容の変更は必ず人の判断を経ます。
8. 取引の再開：その資産の再確認の依頼がすべて閉じたら `LISTABLE` に戻し、最後に再確認した日時を更新します。

再開しても、保留中の決済は自動では完了しません。リスク管理者が保留を解除するか、取引を取り消して返却するかを選びます（[STABLECOIN_SETTLEMENT](STABLECOIN_SETTLEMENT.md)）。

## 計算に変わりがなくても来歴が変われば適格性を確かめ直す理由

NaFT の `analyzeImpact` は、方法論のバージョンが変わると、意味の変わらない Claim にも `previous_package_stale: true` を付けます。リスクエンジンはこれを `PROVENANCE_ONLY` として、次のように扱います。

1. いったん取引を止める。
2. 検証済みの後継のパッケージが取り込まれ、適格であることを確かめる。
3. 自動で取引を再開する。

すべてを人に回すのではなく、検証内容の変更だけを人の判断に回します（[ベンチマーク B](BENCHMARK_REPORT.md)）。

## テストで確かめた動作

| 場面 | 動作 |
| --- | --- |
| 重複 | 同じイベントは1回だけ適用する。同じ event_id で本文が違えば 409 を返す |
| 再送 | 処理済みの連番を別の ID で送ると拒否し、停止の処理は行わない |
| 欠落と順序の逆転 | 3番が2番より先に届くと送信元の資産をすべて止め、2番が届くと欠落が解消する |
| 範囲が分からない | 送信元の資産をすべて止める |
| 取引との競合 | 停止のあとに約定が成立しないことを、HTTP の同時実行で確かめた |
| 決済との競合 | 保留にしたあと、取り消しての返却か、再開後の解除による決済だけを行う。約定から決済までの各段階で失効が届いても、台帳と記録の整合が保たれることを、700操作のランダムな試験で確かめた |
| 方法論の変更 | 検証内容の変更と来歴だけの変更を区別する |
| 後継が不適格 | `EVIDENCE_REQUIRED` の後継では、人が判断しても再開できない |
| 権利と登録簿 | 権利の期限切れは再確認のあとに再開でき、登録簿での取消では再開できない |

## 制約

- 送信元ごとの無通信は `source_max_silence_ms` で検知できますが、既定では無効です。通信の確認を送るのは、内部のコマンド `SOURCE_HEARTBEAT` だけです。
- NaFT のバンドルのイベントを市場へ送るとき、配送の連番は市場の中継の処理が割り当てます。NaFT のサービスが連番を振りながらリアルタイムに送る構成は未実装です。
